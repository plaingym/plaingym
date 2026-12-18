// SPDX-License-Identifier: AGPL-3.0-only
// Credential records from another system's CSV, on existing members. Never a restricted type.
import { and, asc, eq, ilike, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { credentialRecords, credentialTypes, members, RevisionConflictError, assertRevised, revisionGuard, staffProfiles,
  uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { dateSchema, idSchema, type ImportIssue, type ImportPlanRequest, type ImportTargetField } from '@plaingym/shared/contracts';
import { escapeLike } from '../../../lib/escape-like.js';
import { applyProofRetention, clearProof } from '../../credentials/proofs.js';
import { reviewNoticeJob, reviewNoticeKey } from '../../credentials/review.js';
import { recordAudit } from '../../credentials/view.js';
import type { CsvRow } from '../pipeline.csv.js';
import type { CsvMapper, MapperContext, PlannedRow } from './registry.js';
import { message, normalize, parseCredential, type CredentialSource, type Identity } from './credentials.parse.js';

type Reader = Pick<Transaction, 'select'>;
type Person = typeof members.$inferSelect;
type CredentialType = typeof credentialTypes.$inferSelect;
type CredentialRecord = typeof credentialRecords.$inferSelect;

/** Every supplied identity field must match; the email or the names choose the candidates. */
function matches(person: Person, identity: Identity): boolean {
  return (!identity.email || normalize(person.email ?? '') === identity.email)
    && (!identity.firstName || normalize(person.firstName) === identity.firstName)
    && (!identity.lastName || normalize(person.lastName) === identity.lastName)
    && (!identity.dateOfBirth || person.dateOfBirth === identity.dateOfBirth);
}
const primaryKey = (identity: Identity) => JSON.stringify(identity.email ? ['email', identity.email]
  : ['name', identity.firstName, identity.lastName]);
const identityKeys = (identity: Identity) => [
  ...(identity.email ? [JSON.stringify(['email', identity.email])] : []),
  ...(identity.firstName && identity.lastName ? [JSON.stringify(['name', identity.firstName, identity.lastName])] : []),
];
const personKeys = (person: Person) => identityKeys({ email: normalize(person.email ?? ''), firstName: normalize(person.firstName),
  lastName: normalize(person.lastName), dateOfBirth: person.dateOfBirth ?? '' });
async function findPeople(tx: Reader, gymId: string, identities: Identity[]): Promise<Person[]> {
  const unique = [...new Map(identities.map(identity => [primaryKey(identity), identity])).values()], people = new Map<string, Person>();
  for (let offset = 0; offset < unique.length; offset += 100) {
    const found = await tx.select().from(members).where(and(eq(members.gymId, gymId), isNull(members.anonymizedAt), or(
      ...unique.slice(offset, offset + 100).map(identity => identity.email ? eq(members.emailFolded, identity.email)
        : and(eq(members.lastNameFolded, identity.lastName), ilike(members.firstName, escapeLike(identity.firstName)))),
    )));
    for (const person of found) people.set(person.id, person);
  }
  return [...people.values()];
}
function peopleLookup(people: Person[]): (identity: Identity) => Person[] {
  const index = new Map<string, Person[]>();
  for (const person of people) for (const key of personKeys(person)) {
    const entries = index.get(key) ?? []; entries.push(person); index.set(key, entries);
  }
  return identity => (index.get(primaryKey(identity)) ?? []).filter(person => matches(person, identity));
}
/** A type by its ID (in either case) or its name, among the gym's types that aren't archived. */
const typeMatches = (type: CredentialType, name: string) => type.id === name.toLowerCase() || normalize(type.name) === normalize(name);
/** A row's problem with its type's fields, or null: never a restricted type, a number only where the type has one. */
function fieldIssue(type: CredentialType, source: CredentialSource): ['credentialType' | 'credentialNumber' | 'expiresOn', ImportIssue['code'], string] | null {
  // Restricted types (background checks) hold no number and reach only owners and admins: never from a file.
  if (type.restricted) return ['credentialType', 'invalid_value', 'restrictedType'];
  if (source.number && !type.hasNumber) return ['credentialNumber', 'invalid_value', 'noNumber'];
  if (type.expires && !source.expiresOn) return ['expiresOn', 'missing_required', 'missingExpiry'];
  if (!type.expires && source.expiresOn) return ['expiresOn', 'invalid_value', 'noExpiry'];
  return null;
}
/** One record per member, type and expiry date: a renewal has a later expiry, so it's a new record. */
const recordKey = (memberId: string, typeId: string, expiresOn: string | null) => JSON.stringify([memberId, typeId, expiresOn ?? '']);

// Cache only parsed immutable source data. Every analysis resolves gym-owned references again.
interface SourceIndex { rows: Map<number, CredentialSource>; identities: Map<string, CredentialSource[]> }
const files = new WeakMap<readonly CsvRow[], Map<string, SourceIndex>>();
function sourceFile(context: MapperContext, plan: ImportPlanRequest): SourceIndex {
  const mapping = JSON.stringify(plan.mapping), cache = files.get(context.sourceRows) ?? new Map<string, SourceIndex>();
  files.set(context.sourceRows, cache);
  if (!cache.has(mapping)) {
    const rows = new Map(context.sourceRows.map(row => [row.rowNumber, parseCredential(row, plan)])), identities = new Map<string, CredentialSource[]>();
    for (const source of rows.values()) for (const key of identityKeys(source.identity)) {
      const entries = identities.get(key) ?? []; entries.push(source); identities.set(key, entries);
    }
    cache.set(mapping, { rows, identities });
  }
  return cache.get(mapping)!;
}

/** The member and type rows it resolved, their revisions, and the one existing record an update changes. */
const committedSchema = z.object({
  memberId: idSchema, typeId: idSchema, typeRevision: z.int().positive(),
  credentialNumber: z.string().min(1).max(100).nullable(), issuedOn: dateSchema.nullable(), expiresOn: dateSchema.nullable(),
  recordId: idSchema.nullable(), recordRevision: z.int().positive().nullable(),
});

/** The gym's live records held by these members, directly or through a staff profile linked to one. */
async function heldRecords(tx: Reader, gymId: string, memberIds: string[], typeIds: string[], lock = false) {
  if (!memberIds.length || !typeIds.length) return { records: [] as (CredentialRecord & { holder: string })[], linked: new Set<string>() };
  const profiles = await tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId }).from(staffProfiles)
    .where(and(eq(staffProfiles.gymId, gymId), inArray(staffProfiles.memberId, memberIds)));
  const holderOf = new Map(profiles.map(profile => [profile.id, profile.memberId!]));
  const holders = or(inArray(credentialRecords.memberId, memberIds),
    ...(profiles.length ? [inArray(credentialRecords.staffProfileId, profiles.map(profile => profile.id))] : []));
  const query = tx.select().from(credentialRecords).where(and(eq(credentialRecords.gymId, gymId),
    inArray(credentialRecords.typeId, typeIds), inArray(credentialRecords.status, ['current', 'pending']), holders))
    .orderBy(asc(credentialRecords.id));
  const rows = lock ? await query.for('update') : await query;
  return {
    records: rows.map(record => ({ ...record, holder: record.memberId ?? holderOf.get(record.staffProfileId!)! })),
    linked: new Set(profiles.map(profile => profile.memberId!)),
  };
}

/**
 * Whether a record with these dates renews `older`, a dated current record of the same holder and type: one expiring before
 * it, or, when it never expires, one issued on or before it (none when either has no issue date), as approval decides.
 */
function renews(newer: Pick<CredentialRecord, 'expiresOn' | 'issuedOn'>, older: CredentialRecord): boolean {
  if (older.status !== 'current' || older.expiresOn === null) return false;
  if (newer.expiresOn !== null) return older.expiresOn < newer.expiresOn;
  return newer.issuedOn !== null && older.issuedOn !== null && older.issuedOn <= newer.issuedOn;
}

/** The holder's latest current record of the type that a record with these dates renews. */
function renewedBy<T extends CredentialRecord & { holder: string }>(records: readonly T[], holder: string, typeId: string,
  newer: Pick<CredentialRecord, 'expiresOn' | 'issuedOn'>): T | undefined {
  return records.filter(record => record.holder === holder && record.typeId === typeId && renews(newer, record))
    .sort((a, b) => b.expiresOn!.localeCompare(a.expiresOn!) || b.createdAt.getTime() - a.createdAt.getTime())[0];
}

/**
 * Whether approving `approved` replaces `held`, as review decides it (`areas/credentials/review.ts`): one expiring on
 * or before it, or, when it never expires, one issued on or before it (none when either has no issue date), so verifying
 * an older certificate never takes a newer one's file.
 */
function replacedByApproval(approved: CredentialRecord, held: CredentialRecord): boolean {
  if (approved.expiresOn !== null) return held.expiresOn !== null && held.expiresOn <= approved.expiresOn;
  return approved.issuedOn !== null && held.issuedOn !== null && held.issuedOn <= approved.issuedOn;
}

/**
 * Whether a record this import wrote in an earlier chunk takes `verified`'s file, exactly as it would have within one chunk:
 * one the import created that renews it (`renewedBy` picks it among the records the new one could renew), or one the import
 * verified that approval replaces it with. Only records the importer verified since the run began count, so one a colleague
 * adds or approves meanwhile takes nothing. A system actor verifies nobody, so its runs, and a run with no start, keep the file.
 */
function takenOver<T extends CredentialRecord & { holder: string }>(verified: T, records: readonly T[], importer: string | null,
  startedAt: Date | undefined): boolean {
  if (!importer || !startedAt) return false;
  return records.some(held => {
    if (held.id === verified.id || held.holder !== verified.holder || held.typeId !== verified.typeId || held.status !== 'current'
      || held.verifiedBy !== importer || !held.verifiedAt || held.verifiedAt < startedAt) return false;
    // A record the import creates is verified at the instant it is created; a submission was sent in before that.
    return held.createdAt.getTime() === held.verifiedAt.getTime()
      ? renewedBy(records.filter(other => other.id !== held.id), held.holder, held.typeId, held)?.id === verified.id
      : replacedByApproval(held, verified);
  });
}

async function analyze(tx: Reader, rows: readonly CsvRow[], plan: ImportPlanRequest, context: MapperContext): Promise<PlannedRow[]> {
  const file = sourceFile(context, plan), chunk = rows.map(row => file.rows.get(row.rowNumber) ?? parseCredential(row, plan));
  const types = await tx.select().from(credentialTypes).where(and(eq(credentialTypes.gymId, context.gymId), isNull(credentialTypes.archivedAt)));
  const candidates = peopleLookup(await findPeople(tx, context.gymId, chunk.filter(source => !source.issues.length).map(source => source.identity)));
  const resolveType = (source: CredentialSource) => types.filter(type => typeMatches(type, source.type));
  // A row elsewhere in the file can name the same member under another identity (an email in one row, names and a
  // birth date in another). Resolve every row naming this chunk's people, so the first one wins wherever it is.
  const chunkPeople = chunk.filter(source => !source.issues.length).flatMap(source => candidates(source.identity));
  const related = [...new Set(chunkPeople.flatMap(person => personKeys(person).flatMap(key => file.identities.get(key) ?? [])))]
    .filter(source => !source.issues.length).sort((a, b) => a.rowNumber - b.rowNumber);
  const relatedLookup = peopleLookup(await findPeople(tx, context.gymId, related.map(source => source.identity)));
  const firstRows = new Map<string, number>();
  for (const source of related) {
    const people = relatedLookup(source.identity), selected = resolveType(source);
    if (people.length !== 1 || selected.length !== 1 || fieldIssue(selected[0]!, source)) continue;
    const key = recordKey(people[0]!.id, selected[0]!.id, source.expiresOn);
    if (!firstRows.has(key)) firstRows.set(key, source.rowNumber);
  }
  const memberIds = [...new Set(chunkPeople.map(person => person.id))];
  const { records, linked } = await heldRecords(tx, context.gymId, memberIds, types.filter(type => !type.restricted).map(type => type.id));
  return chunk.map(source => {
    const issues = [...source.issues];
    const values: PlannedRow['values'] = { credentialType: source.type, credentialNumber: source.number,
      issuedOn: source.issuedOn, expiresOn: source.expiresOn };
    const fail = (field: ImportTargetField, code: ImportIssue['code'], name: string, params?: Record<string, string | number>) => issues.push({
      rowNumber: source.rowNumber, column: plan.mapping.find(item => item.targetField === field)?.sourceColumn ?? null, code, message: message(name, params),
    });
    if (issues.length) return { rowNumber: source.rowNumber, values, action: 'error', duplicateIds: [], issues };
    const people = candidates(source.identity), selected = resolveType(source);
    if (people.length !== 1) fail('email', 'unknown_reference', people.length ? 'ambiguousMember' : 'unknownMember');
    if (selected.length !== 1) fail('credentialType', 'unknown_reference', selected.length ? 'ambiguousType' : 'unknownType');
    else if (selected[0]!.restricted) fail(...fieldIssue(selected[0]!, source)!);
    if (issues.length) return { rowNumber: source.rowNumber, values, action: 'error', duplicateIds: [], issues };
    const member = people[0]!, type = selected[0]!, problem = fieldIssue(type, source);
    if (type.holders === 'staff' && !linked.has(member.id)) fail('credentialType', 'invalid_value', 'staffOnly');
    if (problem) fail(...problem);
    const first = firstRows.get(recordKey(member.id, type.id, source.expiresOn));
    if (first !== undefined && first < source.rowNumber) fail('credentialType', 'duplicate', 'duplicateRow', { row: first });
    const duplicates = records.filter(record => record.holder === member.id && record.typeId === type.id
      && (record.expiresOn ?? null) === (source.expiresOn ?? null));
    Object.assign(values, { credentialType: type.name, member: `${member.firstName} ${member.lastName}`.trim(),
      memberId: member.id, typeId: type.id, typeRevision: type.revision,
      recordId: duplicates.length === 1 ? duplicates[0]!.id : null, recordRevision: duplicates.length === 1 ? duplicates[0]!.revision : null });
    return { rowNumber: source.rowNumber, values, action: issues.length ? 'error' : 'create',
      duplicateIds: duplicates.map(record => record.id), issues };
  });
}

async function commit(tx: Transaction, rows: readonly PlannedRow[], context: MapperContext): Promise<number> {
  if (rows.length > 100) throw new Error('Credential imports require chunks of at most 100 rows');
  const items = rows.filter(row => !row.issues.length && (row.action === 'create' || row.action === 'update'))
    .map(row => ({ ...committedSchema.parse(row.values), action: row.action }));
  if (!items.length) return 0;
  const { gymId } = context, now = context.clock.now();
  const memberIds = [...new Set(items.map(item => item.memberId))].sort(), typeIds = [...new Set(items.map(item => item.typeId))].sort();
  // Erasure locks the member first, then its records; so does this, and concurrent imports of one member queue here.
  const people = await tx.select({ id: members.id, anonymizedAt: members.anonymizedAt }).from(members)
    .where(and(eq(members.gymId, gymId), inArray(members.id, memberIds))).orderBy(asc(members.id)).for('update');
  // Archiving or changing a type waits for this import, as it waits for a record added by hand.
  const types = await tx.select().from(credentialTypes).where(and(eq(credentialTypes.gymId, gymId), inArray(credentialTypes.id, typeIds)))
    .orderBy(asc(credentialTypes.id)).for('share');
  const { records, linked } = await heldRecords(tx, gymId, memberIds, typeIds, true);
  const seen = new Set(records.map(record => recordKey(record.holder, record.typeId, record.expiresOn)));
  for (const item of items) {
    const person = people.find(row => row.id === item.memberId), type = types.find(row => row.id === item.typeId);
    if (!person || person.anonymizedAt || !type || type.revision !== item.typeRevision || type.archivedAt || type.restricted
      || (type.holders === 'staff' && !linked.has(person.id))) throw new RevisionConflictError();
    if (item.action === 'update') {
      const before = records.find(record => record.id === item.recordId);
      if (!before || before.revision !== item.recordRevision || before.holder !== person.id || before.typeId !== type.id)
        throw new RevisionConflictError();
    }
  }
  const actorUserId = context.actor.kind === 'user' ? context.actor.userId : null;
  const verified = actorUserId ? { verifiedBy: actorUserId, verifiedAt: now } : {};
  const audit = (action: string, row: CredentialRecord, before: object | null) => writeAudit(tx, {
    gymId, actorKind: context.actor.kind, ...(actorUserId ? { actorUserId } : {}),
    action, targetType: 'credential_record', targetId: row.id, before,
    after: { importId: context.runId, ...recordAudit(row) }, occurredAt: now, createdAt: now,
  });
  /** A cleared proof bumps its record's revision; the pipeline deletes the file once this transaction commits. */
  const cleared = (record: CredentialRecord, keys: string[]) => {
    if (!keys.length) return;
    record.revision += 1;
    record.proofKey = null;
    context.releasedFiles?.push(...keys);
  };
  const supersede = async (record: CredentialRecord) => {
    if (record.proofKey) cleared(record, await clearProof(tx, { gymId, recordId: record.id, reason: 'superseded', actorUserId, now }));
  };
  let count = 0;
  // Updates go first: a submission one of them verifies is then renewed by a later record from the same file. A holder's
  // rows of one type take their places in the chunk by expiry, so each renews the one before it whatever the order. Rows
  // in an earlier chunk are already committed: an update here asks `takenOver` about them.
  type Item = (typeof items)[number];
  const holderType = (item: Item) => JSON.stringify([item.memberId, item.typeId]);
  const byExpiry = (list: Item[]) => {
    const queues = new Map<string, Item[]>();
    for (const item of [...list].sort((a, b) => (a.expiresOn ?? '9999-12-31').localeCompare(b.expiresOn ?? '9999-12-31')))
      queues.set(holderType(item), [...queues.get(holderType(item)) ?? [], item]);
    return list.map(item => queues.get(holderType(item))!.shift()!);
  };
  const ordered = [...byExpiry(items.filter(item => item.action !== 'create')), ...byExpiry(items.filter(item => item.action === 'create'))];
  for (const item of ordered) {
    if (item.action === 'create') {
      const key = recordKey(item.memberId, item.typeId, item.expiresOn);
      // A replay, or another import that committed after this one's analysis, already holds this record.
      if (seen.has(key)) continue;
      const renewed = renewedBy(records, item.memberId, item.typeId, item);
      const [row] = await tx.insert(credentialRecords).values({ id: uuidv7(now.getTime()), gymId, createdAt: now,
        typeId: item.typeId, memberId: item.memberId, staffProfileId: null, number: item.credentialNumber,
        issuedOn: item.issuedOn, expiresOn: item.expiresOn, status: 'current', ...verified }).returning();
      seen.add(key);
      records.push({ ...row!, holder: item.memberId });
      await audit(renewed ? 'credential.record.renewed' : 'credential.record.added', row!, renewed ? { renews: renewed.id } : null);
      if (renewed) await supersede(renewed);
    } else {
      const record = records.find(held => held.id === item.recordId)!, pending = record.status === 'pending';
      // Nothing in the row to write on a current record: it keeps its revision and gets no audit.
      if (pending || item.credentialNumber !== null || item.issuedOn !== null) {
        const before = recordAudit(record), guard = revisionGuard(credentialRecords.revision, record.revision);
        // An empty number or issue date in the file keeps the stored one. A submission waiting for review is verified.
        const after = assertRevised(await tx.update(credentialRecords).set({
          ...(item.credentialNumber === null ? {} : { number: item.credentialNumber }),
          ...(item.issuedOn === null ? {} : { issuedOn: item.issuedOn }),
          ...(pending ? { status: 'current', ...verified } : {}), revision: guard.next,
        }).where(and(eq(credentialRecords.gymId, gymId), eq(credentialRecords.id, record.id), guard.matches)).returning());
        Object.assign(record, after);
        await audit(pending ? 'credential.record.approved' : 'credential.record.updated', after, before);
        if (pending) {
          // As approving it does: the current records it replaces give up their files, then its type's retention applies.
          for (const earlier of records.filter(held => held.id !== record.id && held.holder === record.holder
            && held.typeId === record.typeId && held.status === 'current' && replacedByApproval(record, held))) await supersede(earlier);
          const type = types.find(row => row.id === record.typeId)!;
          cleared(record, await applyProofRetention(tx, { gymId, recordId: record.id, type, actorUserId, now }));
          // A record this import wrote in an earlier chunk may already have renewed it, as one in this chunk would after it.
          if (record.proofKey && takenOver(record, records, actorUserId, context.startedAt)) await supersede(record);
          // The holder is told, as when staff approve it: queued in this transaction, so it follows the commit and a rollback
          // drops it. The job key keeps it to one notice however often the chunk is delivered.
          if (actorUserId) await context.enqueue?.(reviewNoticeJob, { recordId: record.id },
            { idempotencyKey: reviewNoticeKey(record.id), maxAttempts: 18 });
        }
      }
    }
    count++;
  }
  return count;
}

/** Credential records on existing members, on the durable import pipeline. */
export const credentialsMapper: CsvMapper = { id: 'credentials', available: true, analyze, commit };
