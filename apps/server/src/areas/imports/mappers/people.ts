// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { auditEvents, households, householdUsers, members, memberTags, memberTagLinks, paymentMethodImports, paymentMethods, revisionGuard, assertRevised, uuidv7, writeAudit, type forGym,
  type Transaction } from '@plaingym/db';
import type { ImportIssue, ImportPlanRequest, ImportPreviewRow } from '@plaingym/shared/contracts';
import { normalizePhone } from '@plaingym/shared/phone';
import type { BankAccountImportRead, Payments } from '../../../infra/payments/index.js';
import { bankAccountType, importedBankDetails } from '../../billing/customer-card-import.js';
import { auditSmsCleared, clearedMemberSms, smsPhoneChange } from '../../members/member-write.js';
import { holdGymSettings, readGymSettings } from '../../settings/settings.js';
import { needsGuardian } from '../../waivers/snapshot.js';
import { t } from '../pipeline.messages.js';
import { csvValue, type CsvRow } from '../pipeline.csv.js';
import { ImportPreparationChanged, type CsvMapper, type MapperContext, type PlannedRow } from './registry.js';
import { detectDateOrder, householdKey, knownKeys, lookupKeys, mapPerson, paymentMethodId, tagKey, type Collection, type DateOrder, type MemberStatus, type Person } from './people.parse.js';

/**
 * Household values shared by every row of a family, taken from its first row that has each one, and what finds the family's
 * existing members: its last names and lookup keys, each once, in row order.
 */
interface Family {
  key: string; name: string; email: string | null; phone: string | null; billingDay: number | null; collection: Collection | null;
  stripeCustomerId: string | null; lastNames: string[]; lookups: string[];
}
/** Issues the whole file decides for a row, besides an in-file duplicate, in the order they are reported. */
const fileIssues = [
  { field: 'householdName', code: 'invalid_value', key: 'familyMismatch' }, { field: 'billingDay', code: 'invalid_value', key: 'familyMismatch' },
  { field: 'collection', code: 'invalid_value', key: 'familyMismatch' },
  { field: 'stripeCustomerId', code: 'invalid_value', key: 'familyMismatch' }, { field: 'stripeCustomerId', code: 'conflict', key: 'usedByOtherFamily' },
  { field: 'stripePaymentMethodId', code: 'conflict', key: 'usedByOtherFamily' },
] as const;
// Each row keeps these as bits of one byte.
if (fileIssues.length > 8) throw new Error('File issues must fit in one byte');
/** Values an update row writes to its member's existing household. */
const householdValues = ['billingDay', 'collection'] as const;
type HouseholdValue = (typeof householdValues)[number];
const collectionCodes: Record<Collection, number> = { automatic: 1, manual: 2 };
/**
 * What the whole file decides for each row, by its position in the source: no mapped row is kept, so a chunk maps its own rows
 * again. `families` holds families of several rows. A family of one is read from the row itself:
 * `familyOf` -1 uses its household key; -2 uses its customer key.
 */
interface FileIndex {
  dateOrder: DateOrder; familyOf: Int32Array; families: Family[];
  /** Bit `i` set: `fileIssues[i]` applies to the row. */
  issues: Uint8Array;
  /** Position of a repeated identity → the row number of its first occurrence. */
  earlier: Map<number, number>;
  /** What each row writes as its household's value, its family's shared one: 0 for none, a billing day, or a collection code. */
  writes: Record<HouseholdValue, Uint8Array>;
  /**
   * Lookup key → the first position with that key whose row writes the value and has no error the file decides. Empty for an
   * unmapped column, or unless matches are updated.
   */
  firstWith: Record<HouseholdValue, Map<string, number>>;
}
/** Household ID → the position of the first row that writes each value to it. */
type FirstRows = Record<HouseholdValue, Map<string, number>>;
type Reader = Pick<Transaction, 'select'>;
const message = (key: string, values?: Record<string, string | number>) => t('imports/people:' + key, values);
const unique = <T>(values: Iterable<T>) => [...new Set(values)];

/** A family's shared values from its rows, in row order. */
function family(key: string, people: readonly Person[]): Family {
  const first = <T>(read: (person: Person) => T | null) => people.map(read).find((value) => value !== null) ?? null;
  const head = people[0]!;
  return { key, name: first((person) => person.householdName) ?? ([head.firstName, head.lastName].filter(Boolean).join(' ') || message('unnamedHousehold')),
    email: first((person) => person.email), phone: first((person) => person.phone), billingDay: first((person) => person.billingDay),
    collection: first((person) => person.collection), stripeCustomerId: first((person) => person.stripeCustomerId),
    lastNames: unique(people.flatMap((person) => person.lastName ? [person.lastName] : [])), lookups: unique(people.flatMap(lookupKeys)) };
}

/**
 * The run's source rows are immutable and complete, so a run analyzes its whole file once.
 * The cache is keyed by that run's own row array (and mapping), never shared across runs or gyms.
 */
const fileIndexes = new WeakMap<readonly CsvRow[], Map<string, FileIndex>>();
function fileIndex(source: readonly CsvRow[], plan: ImportPlanRequest, today: string): FileIndex {
  const updates = plan.duplicatePolicy === 'update', cacheKey = JSON.stringify([plan.mapping, updates, today]);
  const cached = fileIndexes.get(source)?.get(cacheKey);
  if (cached) return cached;
  const birthColumn = plan.mapping.find((item) => item.targetField === 'dateOfBirth')?.sourceColumn;
  const dateOrder = detectDateOrder(birthColumn === undefined ? [] : source.map((row) => csvValue(row, birthColumn)));
  // The mapped rows live only while the index is built.
  const people = source.map((row) => mapPerson(row, plan.mapping, { dateOrder, today }));
  const earlier = new Map<number, number>(), firstSeen = new Map<string, number>();
  people.forEach((person, position) => {
    // Within-file duplicates: the later row is reported; the first occurrence stays importable.
    const first = lookupKeys(person).map((key) => firstSeen.get(key)).find((rowNumber) => rowNumber !== undefined);
    if (first !== undefined) earlier.set(position, first);
    for (const key of knownKeys(person)) if (!firstSeen.has(key)) firstSeen.set(key, person.rowNumber);
  });
  // The closure above keeps the map alive until this function returns: release its keys for the rest of the build.
  firstSeen.clear();
  // Explicit family references take precedence. A shared customer can also group people
  // whose export gives each member an ID but no separate household reference.
  const references = new Set(people.flatMap((person) => person.householdExternalId ? [person.householdExternalId] : []));
  const anchored = (person: Person) => person.householdExternalId !== null || person.externalId !== null && references.has(person.externalId);
  const customerFamilies = new Map<string, Set<string>>();
  for (const person of people) if (person.stripeCustomerId && anchored(person)) {
    const keys = customerFamilies.get(person.stripeCustomerId) ?? new Set<string>();
    keys.add(householdKey(person)); customerFamilies.set(person.stripeCustomerId, keys);
  }
  const groups = new Map<string, number[]>();
  people.forEach((person, position) => {
    const customerKeys = person.stripeCustomerId ? customerFamilies.get(person.stripeCustomerId) : undefined;
    const key = anchored(person) || !person.stripeCustomerId ? householdKey(person)
      : customerKeys?.size === 1 ? [...customerKeys][0]! : JSON.stringify(['customer', person.stripeCustomerId]);
    const group = groups.get(key);
    if (group) group.push(position); else groups.set(key, [position]);
  });
  const index: FileIndex = { dateOrder, familyOf: new Int32Array(people.length).fill(-1), families: [], issues: new Uint8Array(people.length), earlier,
    writes: { billingDay: new Uint8Array(people.length), collection: new Uint8Array(people.length) },
    firstWith: { billingDay: new Map(), collection: new Map() } };
  const customers = new Map<string, string>(), methods = new Map<string, string>();
  for (const [key, positions] of groups) {
    const members = positions.map((position) => people[position]!);
    // A singleton needs only a flag when its customer key takes precedence over its member ID.
    const shared = members.length > 1 ? family(key, members) : undefined;
    if (shared) {
      for (const position of positions) index.familyOf[position] = index.families.length;
      index.families.push(shared);
    } else if (key !== householdKey(members[0]!)) {
      index.familyOf[positions[0]!] = -2;
    }
    positions.forEach((position, i) => {
      const person = members[i]!, flag = (bit: number) => { index.issues[position]! |= 1 << bit; };
      if (shared && person.householdName !== null && person.householdName !== shared.name) flag(0);
      if (shared && person.billingDay !== null && person.billingDay !== shared.billingDay) flag(1);
      if (shared && person.collection !== null && person.collection !== shared.collection) flag(2);
      if (shared && person.stripeCustomerId !== null && person.stripeCustomerId !== shared.stripeCustomerId) flag(3);
      // A Stripe customer or saved payment method belongs to one household.
      const claim = (owners: Map<string, string>, id: string | null, bit: number) => {
        if (id === null) return;
        const owner = owners.get(id);
        if (owner === undefined) owners.set(id, key); else if (owner !== key) flag(bit);
      };
      claim(customers, person.stripeCustomerId, 4);
      claim(methods, person.stripePaymentMethodId, 5);
    });
  }
  // Only update rows write an existing household's values, so other policies never read `firstWith`.
  // A row the file refuses (a cell error, a repeated identity, a family disagreement) is never a household's first row.
  const mapped = updates ? householdValues.filter((field) => plan.mapping.some((item) => item.targetField === field)) : [];
  people.forEach((person, position) => {
    const shared = index.familyOf[position]!, home = shared < 0 ? person : index.families[shared]!;
    index.writes.billingDay[position] = home.billingDay ?? 0;
    index.writes.collection[position] = home.collection ? collectionCodes[home.collection] : 0;
    const written = mapped.filter((field) => index.writes[field][position]);
    const refused = person.issues.length > 0 || earlier.has(position) || index.issues[position] !== 0;
    if (!written.length || refused) return;
    for (const key of lookupKeys(person)) for (const field of written)
      if (!index.firstWith[field].has(key)) index.firstWith[field].set(key, position);
  });
  if (!fileIndexes.has(source)) fileIndexes.set(source, new Map());
  fileIndexes.get(source)!.set(cacheKey, index);
  return index;
}
/**
 * The first rows the chunks of a run found, by the run's own row array: the file index is built again when the day changes, and
 * the run's own updates can change the details a member was matched by. Every attempt of a run parses its upload again, so a
 * resumed run starts without them. A preview never records any.
 */
const runFirstRows = new WeakMap<readonly CsvRow[], FirstRows>();
function runFirst(source: readonly CsvRow[]): FirstRows {
  const kept = runFirstRows.get(source) ?? { billingDay: new Map(), collection: new Map() };
  runFirstRows.set(source, kept);
  return kept;
}
/** The row's position in the source, which lists rows in file order (`parseCsv`); -1 if it isn't there. */
function positionOf(source: readonly CsvRow[], row: CsvRow): number {
  let low = 0, high = source.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1, rowNumber = source[middle]!.rowNumber;
    if (rowNumber === row.rowNumber) return middle;
    if (rowNumber < row.rowNumber) low = middle + 1; else high = middle - 1;
  }
  return -1;
}

interface Existing { id: string; householdId: string; dateOfBirth: string | null }
async function existingMembers(tx: Reader, lastNames: readonly string[]): Promise<Map<string, Existing[]>> {
  const found = new Map<string, Existing[]>();
  if (!lastNames.length) return found;
  // Anonymized members are never matched or updated. Every identity includes the last name.
  const rows = await tx.select({ id: members.id, householdId: members.householdId, firstName: members.firstName, lastName: members.lastName,
    email: members.email, dateOfBirth: members.dateOfBirth }).from(members)
    .where(and(isNull(members.anonymizedAt), inArray(members.lastNameFolded, lastNames))).orderBy(asc(members.id));
  for (const row of rows) for (const key of knownKeys(row)) found.set(key, [...(found.get(key) ?? []),{ id: row.id, householdId: row.householdId, dateOfBirth: row.dateOfBirth }]);
  return found;
}
function matches(found: Map<string, Existing[]>, person: Person): Existing[] {
  const result = new Map<string, Existing>();
  for (const key of lookupKeys(person)) for (const member of found.get(key) ?? []) result.set(member.id, member);
  return [...result.values()];
}
/** Those of the members who have their own login: it needs an adult date of birth, as the member profile's form does (`member_login_birth_date`). */
async function withOwnLogin(tx: Reader, memberIds: readonly string[]): Promise<ReadonlySet<string | null>> {
  if (!memberIds.length) return new Set();
  return new Set((await tx.select({ memberId: householdUsers.memberId }).from(householdUsers)
    .where(and(inArray(householdUsers.memberId, memberIds), eq(householdUsers.scope, 'member')))).map((row) => row.memberId));
}

/**
 * What a chunk needs of its rows' households, in one statement at most: each one's Stripe customer and, for each household in
 * `writing`, the first row of the file that writes each value to one of its members. Members this run created don't count:
 * their rows joined the household, writing nothing to it, and a later chunk must report what the preview reported. During a
 * run, a household keeps the first row an earlier chunk of the run found (`kept`, null in a preview). When members are
 * read and no row has a Stripe value to check (`checksCustomers`), the statement leaves the households out.
 */
async function readHouseholds(tx: Reader, file: FileIndex, { householdIds, writing, checksCustomers, runId, kept }:
  { householdIds: string[]; writing: string[]; checksCustomers: boolean; runId: string; kept: FirstRows | null }) {
  const householdCustomers = new Map<string, string | null>();
  const first: FirstRows = { billingDay: new Map(), collection: new Map() };
  if (!householdIds.length) return { householdCustomers, first };
  const columns = { id: households.id, customer: households.stripeCustomerId }, chosen = inArray(households.id, householdIds);
  if (!writing.length) {
    for (const row of await tx.select(columns).from(households).where(chosen)) householdCustomers.set(row.id, row.customer);
    return { householdCustomers, first };
  }
  const read = { member: { firstName: members.firstName, lastName: members.lastName, email: members.email,
    dateOfBirth: members.dateOfBirth }, creation: auditEvents.after };
  const writers = and(inArray(members.householdId, writing), isNull(members.anonymizedAt));
  const creations = and(eq(auditEvents.gymId, members.gymId), eq(auditEvents.action, 'member.created'),
    eq(auditEvents.targetId, members.id));
  const rows = checksCustomers
    ? await tx.select({ ...columns, ...read }).from(households)
      .leftJoin(members, and(eq(members.gymId, households.gymId), eq(members.householdId, households.id), writers))
      .leftJoin(auditEvents, creations).where(chosen)
    : await tx.select({ id: members.householdId, ...read }).from(members).leftJoin(auditEvents, creations).where(writers);
  for (const row of rows) {
    if ('customer' in row) householdCustomers.set(row.id, row.customer);
    const { id, member, creation } = row;
    if (!member || (creation as { importId?: unknown } | null)?.importId === runId) continue;
    for (const key of knownKeys(member)) for (const field of householdValues) {
      const position = file.firstWith[field].get(key);
      if (position !== undefined && position < (first[field].get(id) ?? Infinity)) first[field].set(id, position);
    }
  }
  // The kept row wins even over an earlier one: what this chunk finds may come from the run's own updates, or from a row the
  // file refused until the day changed.
  if (kept) for (const id of writing) for (const field of householdValues) {
    const position = kept[field].get(id) ?? first[field].get(id);
    if (position === undefined) continue;
    first[field].set(id, position);
    kept[field].set(id, position);
  }
  return { householdCustomers, first };
}

async function analyze(tx: Reader, rows: readonly CsvRow[], plan: ImportPlanRequest, context: MapperContext): Promise<PlannedRow[]> {
  const today = context.clock.now().toISOString().slice(0, 10), source = context.sourceRows, file = fileIndex(source, plan, today);
  const column = (field: string) => plan.mapping.find((item) => item.targetField === field)?.sourceColumn ?? null;
  const chunk = rows.map((row) => {
    const position = positionOf(source, row);
    if (position < 0) throw new Error('Mapper rows must come from the run source, in file order');
    const person = mapPerson(row, plan.mapping, { dateOrder: file.dateOrder, today }), earlier = file.earlier.get(position);
    if (earlier !== undefined) person.issues.push({ rowNumber: row.rowNumber, column: null, code: 'duplicate', message: message('duplicateInFile', { row: earlier }) });
    fileIssues.forEach(({ field, code, key }, bit) => {
      if (file.issues[position]! & 1 << bit) person.issues.push({ rowNumber: row.rowNumber, column: column(field), code, message: message(key) });
    });
    const index = file.familyOf[position]!;
    return { position, person, family: index < 0 ? family(index === -2 ? JSON.stringify(['customer', person.stripeCustomerId])
      : householdKey(person), [person]) : file.families[index]! };
  });
  const families = unique(chunk.map((entry) => entry.family));
  const found = await existingMembers(tx, unique(families.flatMap((family) => family.lastNames)));
  const customers = [...new Set(families.flatMap((family) => family.stripeCustomerId ? [family.stripeCustomerId] : []))];
  const customerHouseholds = new Map((customers.length ? await tx.select({ id: households.id, customer: households.stripeCustomerId })
    .from(households).where(inArray(households.stripeCustomerId, customers)) : []).map((row) => [row.customer!, row.id]));
  // Every existing identity and the saved customer must agree on one household.
  const familyHouseholds = new Map(families.map((family) => {
    const candidates = new Set(family.lookups.flatMap((key) => found.get(key) ?? []).map((member) => member.householdId));
    const customerHome = family.stripeCustomerId ? customerHouseholds.get(family.stripeCustomerId) : undefined;
    if (customerHome) candidates.add(customerHome);
    return [family.key, [...candidates]];
  }));
  const targets = chunk.map(({ position, person, family }) => {
    const duplicates = matches(found, person);
    // An update stays in the member's own household; moving members is a staff decision.
    return { position, person, family, duplicates, householdId: duplicates.length === 1 ? duplicates[0]!.householdId
      : duplicates.length ? null : familyHouseholds.get(family.key)?.[0] ?? null };
  });
  // Every update row writes its household's values, so rows for one existing household must agree, wherever they are in the file.
  // A row that matches several members writes nothing, but it can be the first row of each one's household. A run records that
  // now, before an update changes the details it matched; a preview changes nothing, so a later chunk still finds it.
  const writers = plan.duplicatePolicy !== 'update' ? [] : targets.filter(({ position, duplicates }) =>
    (duplicates.length === 1 || !context.preview) && householdValues.some((field) => file.writes[field][position]));
  const writing = unique(writers.flatMap(({ duplicates }) => duplicates.map((member) => member.householdId)));
  const { householdCustomers, first } = await readHouseholds(tx, file, {
    householdIds: unique([...targets.flatMap((target) => target.householdId ? [target.householdId] : []), ...writing]),
    writing, runId: context.runId, kept: context.preview ? null : runFirst(source),
    checksCustomers: chunk.some(({ person, family }) => family.stripeCustomerId !== null || person.stripePaymentMethodId !== null),
  });
  const methodIds = [...new Set(chunk.flatMap(({ person }) => person.stripePaymentMethodId ? [person.stripePaymentMethodId] : []))];
  const savedMethods = new Map((methodIds.length ? await tx.select({ id: paymentMethods.processorId,
    householdId: paymentMethods.householdId })
    .from(paymentMethods).where(inArray(paymentMethods.processorId, methodIds)) : []).map((row) => [row.id, row]));
  // The member each update row would record as a child, whose date on record an earlier row of the chunk may have corrected.
  // The commit checks again with the member locked.
  const corrected = new Set<string>();
  const madeChild = targets.map(({ person: { dateOfBirth }, duplicates }) => {
    const [member] = duplicates;
    if (plan.duplicatePolicy !== 'update' || !member || duplicates.length > 1 || dateOfBirth === null) return null;
    const changes = dateOfBirth !== member.dateOfBirth;
    if (needsGuardian(dateOfBirth, context.clock.now(), context.timezone)) return changes || corrected.has(member.id) ? member.id : null;
    if (changes) corrected.add(member.id);
    return null;
  });
  const ownLogin = await withOwnLogin(tx, unique(madeChild.flatMap((id) => id ?? [])));
  return targets.map(({ position, person, family, duplicates, householdId }, index) => {
    const issues: ImportIssue[] = [...person.issues];
    const issue = (field: string, code: ImportIssue['code'], key: string, values?: Record<string, string>) =>
      issues.push({ rowNumber: person.rowNumber, column: column(field), code, message: message(key, values) });
    if (duplicates.length === 1) for (const field of householdValues) {
      const written = file.writes[field][position]!, reference = first[field].get(householdId!);
      // The first row keeps its value; a later row that writes another one is refused, unless its family check already did.
      if (written && reference !== undefined && reference < position && file.writes[field][reference] !== written
        && !issues.some((other) => other.column === column(field) && other.message === message('familyMismatch')))
        issue(field, 'invalid_value', 'familyMismatch');
    }
    const child = madeChild[index];
    if (child && ownLogin.has(child)) issue('dateOfBirth', 'invalid_value', 'memberLoginBirthDate');
    if ((familyHouseholds.get(family.key)?.length ?? 0) > 1) issue('householdExternalId', 'conflict', 'ambiguousFamily');
    const customer = family.stripeCustomerId, current = householdId ? householdCustomers.get(householdId) ?? null : null;
    if (customer) {
      const owner = customerHouseholds.get(customer);
      if (owner !== undefined && owner !== householdId) issue('stripeCustomerId', 'conflict', 'customerInUse');
      else if (current && current !== customer) issue('stripeCustomerId', 'conflict', 'customerConflict');
    }
    if (person.stripePaymentMethodId) {
      const id = person.stripePaymentMethodId;
      const saved = savedMethods.get(id);
      const bank = context.stripePaymentMethods?.banks.get(id);
      const stripeCustomer = customer ?? current;
      if (saved && saved.householdId !== householdId)
        issue('stripePaymentMethodId', 'conflict', 'paymentMethodInUse');
      else if (!saved && context.stripePaymentMethods?.notConnected.has(id))
        issue('stripePaymentMethodId', 'invalid_value', 'paymentMethodNeedsStripe');
      else if (!saved && context.stripePaymentMethods?.failedChecks.has(id))
        issue('stripePaymentMethodId', 'invalid_value', 'paymentMethodCheckFailed');
      else if (!saved && bank) {
        const { currency } = context.stripePaymentMethods!;
        if (bank.status === 'unavailable') issue('stripePaymentMethodId', 'invalid_value', 'bankAccountUnavailable');
        else if (bank.method.customerId !== stripeCustomer)
          issue('stripePaymentMethodId', 'conflict', 'bankAccountCustomer');
        else if (bank.householdId !== undefined && bank.householdId !== householdId)
          issue('stripePaymentMethodId', 'conflict', 'paymentMethodInUse');
        else if (bank.method.type !== bankAccountType(currency))
          issue('stripePaymentMethodId', 'invalid_value', 'bankAccountCurrency', { currency });
        else if (bank.method.type === 'acss_debit' && !bank.method.mandateId)
          issue('stripePaymentMethodId', 'invalid_value', bank.method.mandateReadDenied ? 'bankAccountMandatePermission' : 'bankAccountMandate');
      }
      if (!stripeCustomer) issue('stripeCustomerId', 'missing_required', 'paymentMethodNeedsCustomer');
    }
    // Only update rows change an existing household, so a relative joining one shows no billing day or collection.
    const joins = !duplicates.length && householdId !== null;
    const values: ImportPreviewRow['values'] = Object.fromEntries(Object.entries({
      externalId: person.externalId, firstName: person.firstName, lastName: person.lastName, email: person.email,
      dateOfBirth: person.dateOfBirth, status: person.status, phone: person.phone, emailOptOut: person.emailOptOut,
      tags: person.tags.length ? person.tags.join('; ') : null, householdExternalId: person.householdExternalId,
      householdName: family.name, householdEmail: family.email, householdPhone: family.phone, billingDay: joins ? null : family.billingDay,
      collection: joins ? null : family.collection, stripeCustomerId: customer, stripePaymentMethodId: person.stripePaymentMethodId, householdId, familyKey: family.key,
    }).filter(([, value]) => value !== null));
    return { rowNumber: person.rowNumber, values, action: issues.length ? 'error' : 'create', duplicateIds: duplicates.map((member) => member.id), issues };
  });
}

/** Typed access to the values `analyze` produced; commit never re-reads the source. */
function planned(row: PlannedRow) {
  const text = (key: string) => typeof row.values[key] === 'string' ? row.values[key] as string : null;
  return {
    externalId: text('externalId'), firstName: text('firstName')!, lastName: text('lastName')!, email: text('email'),
    dateOfBirth: text('dateOfBirth'), status: text('status') as MemberStatus | null, phone: text('phone'),
    emailOptOut: typeof row.values.emailOptOut === 'boolean' ? row.values.emailOptOut : null,
    tags: text('tags')?.split('; ') ?? [], householdExternalId: text('householdExternalId'), householdName: text('householdName')!,
    householdEmail: text('householdEmail'), householdPhone: text('householdPhone'),
    billingDay: typeof row.values.billingDay === 'number' ? row.values.billingDay : null,
    collection: text('collection') as Collection | null,
    stripeCustomerId: text('stripeCustomerId'), stripePaymentMethodId: text('stripePaymentMethodId'), householdId: text('householdId'), familyKey: text('familyKey')!,
  };
}

async function commit(tx: Transaction, rows: readonly PlannedRow[], context: MapperContext): Promise<number> {
  const now = context.clock.now();
  const verified = context.stripePaymentMethods;
  const writesBank = verified && rows.some(row => typeof row.values.stripePaymentMethodId === 'string'
    && verified.banks.has(row.values.stripePaymentMethodId));
  if (writesBank) await holdGymSettings(tx, context.gymId);
  const { address: { country }, currency, revision } = await readGymSettings(tx, context.gymId);
  if (writesBank && revision !== verified.settingsRevision)
    throw new ImportPreparationChanged('Gym settings changed after reading payment methods');
  // Audits name the import run and the target, never personal details.
  const audit = (action: string, targetType: string, targetId: string) => writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
    ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
    action, targetType, targetId, after: { importId: context.runId }, occurredAt: now });
  // Lock the rows' existing households by ID first, the order other work that locks several takes, so neither side deadlocks.
  // An update row writes its member's household of now: the member can have moved since the analysis. One household needs no
  // order: its row locks it. Each row below still locks the household it writes, such as one a member moves to from here on.
  // Every household lock here is `no key update`, which leaves foreign-key checks free: work that holds a later row's member
  // while it adds a row naming the household, such as an announcement's unsubscribe link, never waits on this chunk.
  const updated = rows.flatMap((row) => row.action === 'update' ? row.duplicateIds[0]! : []);
  const owners = updated.length ? await tx.select({ householdId: members.householdId }).from(members).where(inArray(members.id, updated)) : [];
  const existing = unique([...owners.map((member) => member.householdId),
    ...rows.flatMap((row) => row.action === 'update' ? [] : planned(row).householdId ?? [])]);
  if (existing.length > 1) await tx.select({ id: households.id }).from(households).where(inArray(households.id, existing))
    .orderBy(asc(households.id)).for('no key update');
  const created = new Map<string, string>();
  let tags: Map<string, string> | undefined;
  for (const row of rows) {
    const value = planned(row);
    let memberId: string, householdId: string;
    if (row.action === 'update') {
      memberId = row.duplicateIds[0]!;
      const current = await (async () => {
        for (let round = 0; round < 3; round++) {
          const [owner] = await tx.select({ householdId: members.householdId }).from(members).where(eq(members.id, memberId));
          if (!owner) throw new Error('Import target member is unavailable');
          await tx.select({ id: households.id }).from(households).where(eq(households.id, owner.householdId)).for('no key update');
          const [rechecked] = await tx.select({ householdId: members.householdId }).from(members).where(eq(members.id, memberId));
          if (!rechecked) throw new Error('Import target member is unavailable');
          if (rechecked.householdId !== owner.householdId) continue;
          const [locked] = await tx.select({ householdId: members.householdId, firstName: members.firstName, lastName: members.lastName,
            email: members.email, phone: members.phone, dateOfBirth: members.dateOfBirth, status: members.status, emailOptOut: members.emailOptOut,
            phoneE164: members.phoneE164, smsNoticesConsentAt: members.smsNoticesConsentAt, smsNoticesConsentSource: members.smsNoticesConsentSource,
            smsAnnouncementsConsentAt: members.smsAnnouncementsConsentAt, smsAnnouncementsConsentSource: members.smsAnnouncementsConsentSource,
            anonymizedAt: members.anonymizedAt, revision: members.revision }).from(members).where(eq(members.id, memberId)).for('update');
          if (!locked || locked.anonymizedAt || locked.householdId !== owner.householdId) throw new Error('Import target member is unavailable');
          return locked;
        }
        throw new Error('Import target member is unavailable');
      })();
      householdId = current.householdId;
      if (current.householdId !== value.householdId && (value.stripeCustomerId || value.stripePaymentMethodId))
        throw new ImportPreparationChanged('Member moved to another household after analysis');
      const changes = Object.fromEntries(Object.entries({ firstName: value.firstName, lastName: value.lastName, email: value.email,
        phone: value.phone, dateOfBirth: value.dateOfBirth, status: value.status, emailOptOut: value.emailOptOut })
        .filter(([key, next]) => next !== null && current[key as keyof typeof current] !== next));
      // A login made since the analysis: a new one waits for the household, held here. The next attempt reports the row.
      if (value.dateOfBirth && value.dateOfBirth !== current.dateOfBirth && needsGuardian(value.dateOfBirth, now, context.timezone)
        && (await withOwnLogin(tx, [memberId])).size)
        throw new ImportPreparationChanged('Member got their own login after analysis');
      if (Object.keys(changes).length) {
        const { changedPhone, phoneE164, changedNumber } = smsPhoneChange(current, value.phone ?? undefined, country);
        const guard = revisionGuard(members.revision, current.revision);
        assertRevised(await tx.update(members).set({ ...changes, revision: guard.next,
          ...(changedPhone ? { phoneE164, ...(changedNumber ? clearedMemberSms : {}) } : {}) })
          .where(and(eq(members.id, memberId), guard.matches, isNull(members.anonymizedAt))).returning({ id: members.id }));
        if (changedNumber) await auditSmsCleared(tx, context, 'member', memberId, current, 'import', now);
        await audit('member.updated', 'member', memberId);
      }
    } else {
      const family = value.familyKey;
      householdId = value.householdId ?? created.get(family) ?? '';
      if (!householdId) {
        householdId = uuidv7();
        await tx.insert(households).values({ id: householdId, gymId: context.gymId, name: value.householdName, email: value.householdEmail,
          phone: value.householdPhone, phoneE164: normalizePhone(value.householdPhone, country), stripeCustomerId: value.stripeCustomerId, ...(value.billingDay ? { billingDay: value.billingDay } : {}),
          ...(value.collection ? { collection: value.collection } : {}), createdAt: now });
        await audit('household.created', 'household', householdId);
        created.set(family, householdId);
      }
      memberId = uuidv7();
      // A member added to an existing household is stamped after the wait for that household, which an erasure holds while
      // it stores its own time. The insert's `household_joined_at` is the database's time at that moment: one read before
      // the wait would make the erased last member's erasure look like it came after this member joined, so a failing debit
      // of that household would not be held. Same lock as below, taken earlier.
      if (value.householdId) await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for('no key update');
      await tx.insert(members).values({ id: memberId, gymId: context.gymId, householdId, firstName: value.firstName, lastName: value.lastName,
        email: value.email, phone: value.phone, phoneE164: normalizePhone(value.phone, country), dateOfBirth: value.dateOfBirth, ...(value.status ? { status: value.status } : {}),
        ...(value.emailOptOut !== null ? { emailOptOut: value.emailOptOut } : {}), createdAt: value.householdId ? context.clock.now() : now });
      await audit('member.created', 'member', memberId);
    }
    // Existing households gain a missing Stripe customer; an update also applies the billing day and how the household
    // pays. Their billing phone, and with it the household's SMS consent, is never changed by an import.
    const [home] = await tx.select({ customer: households.stripeCustomerId, billingDay: households.billingDay,
      collection: households.collection, revision: households.revision })
      .from(households).where(eq(households.id, householdId)).for('no key update');
    if (!home) throw new Error('Import household is unavailable');
    if (value.stripeCustomerId && home.customer && home.customer !== value.stripeCustomerId) throw new Error('Household has another Stripe customer');
    const householdChanges = { ...(value.stripeCustomerId && !home.customer ? { stripeCustomerId: value.stripeCustomerId } : {}),
      ...(row.action === 'update' && value.billingDay && value.billingDay !== home.billingDay ? { billingDay: value.billingDay } : {}),
      ...(row.action === 'update' && value.collection && value.collection !== home.collection ? { collection: value.collection } : {}) };
    if (Object.keys(householdChanges).length) {
      const guard = revisionGuard(households.revision, home.revision);
      assertRevised(await tx.update(households).set({ ...householdChanges, revision: guard.next })
        .where(and(eq(households.id, householdId), guard.matches)).returning({ id: households.id }));
      await audit('household.updated', 'household', householdId);
    }
    if (value.tags.length) {
      tags ??= new Map((await tx.select({ id: memberTags.id, name: memberTags.name }).from(memberTags)).map((tag) => [tagKey(tag.name), tag.id]));
      for (const name of value.tags) {
        let tagId = tags.get(tagKey(name));
        if (!tagId) {
          const [tag] = await tx.insert(memberTags).values({ id: uuidv7(), gymId: context.gymId, name, createdAt: now }).onConflictDoNothing().returning({ id: memberTags.id });
          if (tag) await audit('member_tag.created', 'member_tag', tag.id);
          tagId = tag?.id ?? (await tx.select({ id: memberTags.id }).from(memberTags).where(eq(memberTags.name, name)))[0]!.id;
          tags.set(tagKey(name), tagId);
        }
        const [link] = await tx.insert(memberTagLinks).values({ id: uuidv7(), gymId: context.gymId, memberId, tagId, createdAt: now })
          .onConflictDoNothing().returning({ id: memberTagLinks.id });
        if (link) await audit('member.tag.added', 'member', memberId);
      }
    }
    // Saved payment methods are stored for later billing; importing never charges them.
    if (value.stripePaymentMethodId) {
      const [method] = await tx.select({ householdId: paymentMethods.householdId }).from(paymentMethods)
        .where(eq(paymentMethods.processorId, value.stripePaymentMethodId));
      if (method && method.householdId !== householdId) throw new Error('Payment method belongs to another household');
      if (!method) {
        const bank = verified?.banks.get(value.stripePaymentMethodId);
        if (bank && (bank.status !== 'found' || bank.method.type !== bankAccountType(currency)
          || bank.method.customerId !== (home.customer ?? value.stripeCustomerId)
          || bank.householdId !== undefined && bank.householdId !== householdId
          || bank.method.type === 'acss_debit' && !bank.method.mandateId))
          throw new ImportPreparationChanged('Bank account currency, customer or mandate changed after analysis');
        const [preferred] = await tx.select({ id: paymentMethods.id }).from(paymentMethods)
          .where(and(eq(paymentMethods.householdId, householdId), eq(paymentMethods.isDefault, true))).for('update');
        const id = uuidv7();
        await tx.insert(paymentMethods).values({ id, gymId: context.gymId, householdId, processorId: value.stripePaymentMethodId,
          ...(bank ? importedBankDetails(bank.method) : {}), isDefault: !preferred, createdAt: now });
        await audit('payment_method.created', 'payment_method', id);
        // Marks the card imported, not saved through Stripe: a test-to-live switch keeps it (`settings/integrations.query.ts`).
        await tx.insert(paymentMethodImports).values({ id: uuidv7(), gymId: context.gymId, paymentMethodId: id, importedAt: now });
      }
    }
  }
  return rows.length;
}

export const peopleMapper: CsvMapper = { id: 'people', available: true, analyze, commit };

export function createPeopleMapper(scope: typeof forGym, paymentsFor?: (gymId: string) => Promise<Payments | null>): CsvMapper {
  return { ...peopleMapper, async prepare(rows, plan, context) {
    const column = plan.mapping.find(item => item.targetField === 'stripePaymentMethodId')?.sourceColumn;
    if (!column) return context;
    const ids = unique(rows.map(row => csvValue(row, column).trim()).filter(value => paymentMethodId.test(value)));
    if (!ids.length) return context;
    const { currency, settingsRevision, stored } = await scope(context.gymId, async tx => {
      const { currency, revision: settingsRevision } = await readGymSettings(tx, context.gymId);
      const stored = await tx.select({ id: paymentMethods.processorId }).from(paymentMethods).where(inArray(paymentMethods.processorId, ids));
      return { currency, settingsRevision, stored: new Set(stored.map(row => row.id)) };
    });
    const pending = ids.filter(id => id.startsWith('pm_') && !stored.has(id));
    const banks = new Map<string, NonNullable<BankAccountImportRead>>();
    const notConnected = new Set<string>();
    const failedChecks = new Set<string>();
    let provider: Payments | null | undefined;
    if (pending.length) {
      try { provider = await paymentsFor?.(context.gymId) ?? null; }
      catch (error) {
        if (error instanceof ImportPreparationChanged) throw error;
        if (!context.preview) for (const id of pending) failedChecks.add(id);
      }
      if (provider === null) for (const id of pending) notConnected.add(id);
    }
    if (provider && !context.preview) {
      const concurrency = 4;
      for (let offset = 0; offset < pending.length; offset += concurrency) {
        await Promise.all(pending.slice(offset, offset + concurrency).map(async id => {
          let result: BankAccountImportRead;
          try { result = await provider.readBankAccountForImport(id, currency === 'CAD'); }
          catch (error) {
            if (error instanceof ImportPreparationChanged) throw error;
            failedChecks.add(id);
            return;
          }
          if (result?.status === 'found' && result.method.id !== id) throw new Error('Unresolved Stripe payment method identity');
          if (result) banks.set(id, result);
        }));
      }
    }
    return { ...context, stripePaymentMethods: { currency, settingsRevision, banks, notConnected, failedChecks } };
  } };
}
