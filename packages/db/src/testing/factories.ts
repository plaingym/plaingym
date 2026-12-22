// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { eq, getTableColumns, getTableName, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import type { scopedDatabase, Transaction } from '../client.js';
import { uuidv7 } from '../id.js';
import * as schema from '../schema/index.js';
type TableName = keyof typeof schema;
type Insert<K extends TableName> = (typeof schema)[K]['$inferInsert'];
type Row<K extends TableName> = (typeof schema)[K]['$inferSelect'];
const date = new Date('2026-01-15T12:00:00Z');
const snapshot = '{"body":"I agree.","signer":"Test Member","version":1}';
const defaults = {
  gyms: () => ({ name: 'Test Gym', slug: uuidv7() }),
  gymDomains: () => ({ hostname: uuidv7() + '.example.test' }),
  authUser: () => ({ name: 'Test User', email: uuidv7() + '@example.test' }),
  authSession: () => ({ token: uuidv7(), expiresAt: new Date('2026-02-01Z') }),
  authAccount: () => ({ accountId: uuidv7(), providerId: 'credential' }),
  authVerification: () => ({ identifier: uuidv7(), value: 'hashed-test-value', expiresAt: new Date('2026-02-01Z') }),
  authRateLimit: () => ({ key: uuidv7(), count: 1, lastRequest: date.getTime() }),
  intakeRateLimits: () => ({ routeKey: 'test', clientKey: uuidv7(), count: 1, windowStart: date, expiresAt: new Date(date.getTime() + 60_000) }),
  households: () => ({ name: 'Test Household' }),
  householdUsers: () => ({ scope: 'payer' }),
  members: () => ({ firstName: 'Test', lastName: 'Member' }),
  memberTags: () => ({ name: uuidv7() }), memberTagLinks: () => ({}),
  staffRoles: () => ({ role: 'coach' }), staffProfiles: () => ({ displayName: 'Test Coach' }),
  installedPacks: () => ({ packId: uuidv7(), version: 1 }),
  rankSystems: () => ({ name: 'Test progression' }), programs: () => ({ name: uuidv7() }),
  ranks: () => ({ name: 'Level 1', position: 0 }), memberRanks: () => ({ promotedAt: date }),
  classTags: () => ({ name: uuidv7() }),
  classTemplates: () => ({ name: 'Test Class', weekday: 1, localStartTime: '18:00', durationMinutes: 60 }),
  classTemplatePrograms: () => ({}), classTemplateTags: () => ({}),
  classSessions: () => ({ name: 'Test Class', startsAt: date, endsAt: new Date('2026-01-15T13:00:00Z') }),
  classSessionPrograms: () => ({}), classSessionTags: () => ({}), classCoverRequests: () => ({}),
  attendances: () => ({ occurredAt: date, source: 'coach' }),
  classBookings: () => ({ bookedByKind: 'staff' }),
  taxRates: () => ({ name: 'Test tax', rateMillionths: 50_000 }),
  plans: () => ({ name: 'Test Plan', amountCents: 10000, interval: 'monthly' }),
  planTaxRates: () => ({}),
  discounts: () => ({ name: uuidv7(), percentBasisPoints: 1000, duration: 'forever' }),
  discountPlans: () => ({}),
  membershipDiscounts: () => ({ name: 'Test Discount', percentBasisPoints: 1000, waivesSignupFee: false,
    duration: 'forever', appliedAt: date }),
  chargeTypes: () => ({ name: 'Test Charge', amountCents: 2000 }),
  chargeTypeTaxRates: () => ({}),
  classPacks: () => ({ name: 'Test Class Pack', amountCents: 10000, credits: 10 }),
  classPackTaxRates: () => ({}),
  classPackSales: () => ({ credits: 10 }),
  classCreditEntries: () => ({ kind: 'adjust', credits: 10, adjustmentId: uuidv7(), reason: 'Test adjustment' }),
  memberships: () => ({ interval: 'monthly', amountCents: 10000, nextDueOn: '2026-02-15', startsOn: '2026-01-15' }),
  invoices: () => ({ kind: 'one_off', dueOn: '2026-01-15', amountCents: 10000 }),
  invoiceSequences: () => ({}),
  invoiceLineItems: () => ({ kind: 'charge', description: 'Test charge', amountCents: 10000 }),
  paymentMethods: () => ({ processorId: 'pm_' + uuidv7(), brand: 'visa', last4: '4242' }),
  paymentAttempts: () => ({ attemptNumber: 1, amountCents: 10000, savedPaymentMethod: 'pm_test', stripeCustomerId: 'cus_test' }),
  payments: () => ({ method: 'cash', amountCents: 10000, paidAt: date }),
  refunds: () => ({ amountCents: 1000 }),
  billingTransitionEffects: () => ({ kind: 'receipt', work: { kind: 'receipt' } }),
  invoicePaymentIntents: () => ({ paymentIntentId: 'pi_' + uuidv7(), kind: 'processing', sequence: 1, recordedAt: date }),
  unsavedPaymentMethods: () => ({ processorId: 'pm_' + uuidv7() }),
  stripeEventRecovery: () => ({ eventId: uuidv7() }),
  gymRestores: () => ({ completedAt: date }),
  waiverTemplates: () => ({ name: uuidv7(), version: 1, body: 'I agree.' }),
  waiverSignatures: () => ({ snapshot, snapshotHash: createHash('sha256').update(snapshot).digest('hex'),
    signatureImageKey: 'test/signature.png', signatureImageHash: 'a'.repeat(64), signedAt: date, ipAddress: '127.0.0.1' }),
  kioskDevices: () => ({ name: 'Test Kiosk', tokenHash: createHash('sha256').update(uuidv7()).digest('hex') }),
  linkCampaigns: () => ({ name: 'Test campaign', purpose: 'update_card' }),
  signedLinks: () => ({ tokenHash: createHash('sha256').update(uuidv7()).digest('hex'), purpose: 'update_card', expiresAt: new Date('2026-02-01Z') }),
  signedLinkSessions: () => ({ sessionId: 'cs_' + uuidv7(), kind: 'checkout', startedAt: date }),
  jobs: () => ({ name: 'test', runAt: date, idempotencyKey: uuidv7() }),
  jobScheduleCursors: () => ({ name: 'test.' + uuidv7(), expression: '0 0 * * *', timezone: 'UTC', lastOccurrence: date }),
  backupRuns: () => ({ kind: 'manual', startedAt: date, objectPrefix: uuidv7() }),
  stripeEvents: () => ({ eventId: 'evt_' + uuidv7(), type: 'test.event', payload: {} }),
  auditEvents: () => ({ actorKind: 'system', action: 'test.created', targetType: 'test', targetId: uuidv7(), occurredAt: date }),
  auditCatchupMarks: () => ({ step: 'test.' + uuidv7(), readCreatedAt: date, readId: uuidv7() }),
  emailOutbox: () => ({ recipient: 'test@example.test', subject: 'Test', html: '<p>Test</p>', text: 'Test', sentAt: date }),
  smsOutbox: () => ({ recipient: '+12025550123', body: 'Test', sentAt: date }),
  smsDeliveries: () => ({ key: 'test.delivery:' + uuidv7(), state: 'accepted', updatedAt: date }),
  smsDailyUsage: () => ({ day: '2026-11-16' }),
  smsOptedOutNumbers: () => ({ phoneE164: '+12025550123', optedOutAt: date }),
  emailDeliveries: () => ({ key: 'test.delivery:' + uuidv7(), state: 'accepted', updatedAt: date }),
  announcements: () => ({ sendGeneration: uuidv7(), subject: 'Gym update', body: 'Welcome to class.', audience: { statuses: ['active'], programIds: [] } }),
  announcementRecipients: () => ({ updatedAt: date }),
  announcementSmsRecipients: () => ({ updatedAt: date, memberIds: [uuidv7()] }),
  announcementOptOuts: () => ({}),
  leads: () => ({}),
  leadContacts: () => ({ occurredAt: date, channel: 'call' }),
  publicRequests: () => ({ action: 'public.privates.received', requestId: uuidv7() }),
  privateLessonTypes: () => ({ name: 'Test private lesson', durationMinutes: 60 }),
  privateLessonTypeTaxRates: () => ({}),
  privateInstructors: () => ({}),
  privateInstructorRates: () => ({ amountCents: 8000 }),
  privateAvailabilityWindows: () => ({ weekday: 1, startMinute: 540, endMinute: 1020 }),
  privateTimeOff: () => ({ startsAt: date, endsAt: new Date('2026-01-15T14:00:00Z') }),
  privateBookings: () => ({ startsAt: date, endsAt: new Date('2026-01-15T13:00:00Z'), status: 'confirmed', payment: 'credit',
    amountCents: 8000, requestId: uuidv7(), bookedByKind: 'staff', rulePaymentMode: 'online', ruleCutoffHours: 24, ruleLateCancelKeeps: true }),
  privateBookingRefunds: () => ({}),
  privateLessonPacks: () => ({ name: 'Test private lesson pack', lessons: 5, amountCents: 35000 }),
  privateLessonPackTaxRates: () => ({}),
  privateLessonPackSales: () => ({ lessons: 5 }),
  privateCreditEntries: () => ({ kind: 'grant', credits: 5 }),
  importRuns: () => ({ input: { uploadId: uuidv7(), mapper: 'people', mapping: [{ sourceColumn: 'Name', targetField: 'firstName' }],
    duplicatePolicy: 'error', dryRun: false }, actor: { kind: 'system' }, timezone: 'UTC', dryRun: false, totalRows: 1, updatedAt: date }),
  importChunks: () => ({ position: 0, rowCount: 1 }),
  exportRuns: () => ({ datasets: [], updatedAt: date }),
  displaySettings: () => ({}),
  displayDocuments: () => ({ title: 'Test document', kind: 'text', body: 'Show up.', position: 0 }),
  roundTimers: () => ({ name: 'Test rounds', publicKey: createHash('sha256').update(uuidv7()).digest('base64url').slice(0, 22),
    rounds: 3, roundSeconds: 180, restSeconds: 60 }),
  gymStripeStates: () => ({}),
  stripeDisconnects: () => ({ disconnectedAt: date }),
  expiredCheckoutSessions: () => ({ sessionId: 'cs_' + uuidv7(), recordedAt: date }),
  householdStripeCustomers: () => ({ customerId: 'cus_' + uuidv7() }),
  stripeCustomerCreations: () => ({}),
  invoiceDisputeRecords: () => ({ disputeId: 'dp_' + uuidv7() }),
  disputeReversalEntries: () => ({ amountCents: 10000, occurredAt: date }),
  paymentMethodImports: () => ({ importedAt: date }),
  erasureCustomerRedactions: () => ({ householdId: uuidv7(), stripeCustomerId: `cus_test${uuidv7().replaceAll('-', '')}` }),
  erasureRedactionJobs: () => ({ jobKey: `redact-earlier:${uuidv7()}` }),
  erasureBillingEmailClears: () => ({ erasureId: uuidv7(), householdId: uuidv7() }),
  gymMarkers: () => ({ key: 'waiver.signature_image.deleted', subjectId: uuidv7(), setAt: date }),
  credentialTypes: () => ({ name: uuidv7() }),
  credentialTypeClassTags: () => ({}),
  credentialRecords: () => ({ status: 'current' }),
  credentialReminderSends: () => ({ step: 30, sentAt: date }),
  credentialSettings: () => ({}),
  websiteDesigns: () => ({ status: 'draft' }),
} satisfies { [K in TableName]: () => Partial<Insert<K>> };
export const factoryTableNames = Object.keys(defaults) as TableName[];
const bySqlName = new Map<string, TableName>(Object.entries(schema).map(([key, table]) => [getTableName(table), key as TableName]));
/**
 * Required dependencies are inserted in the same gym; optional relationships remain empty.
 * Money rows, including generated dependencies, use the gym's currency unless a test overrides it.
 */
export function createFactories(database: Pick<ReturnType<typeof scopedDatabase>, 'forGym'>) {
  async function build(tx: Transaction, name: TableName, gymId: string, overrides: Record<string, unknown>): Promise<Record<string, unknown>> {
    const table = schema[name];
    const columns = getTableColumns(table);
    const inherited: Record<string, unknown> = {};
    if (name !== 'gyms' && 'currency' in columns && overrides.currency === undefined) {
      const [gym] = await tx.select({ currency: schema.gyms.currency }).from(schema.gyms).where(eq(schema.gyms.id, gymId));
      if (!gym) throw new Error('Factory gym does not exist');
      inherited.currency = gym.currency;
    }
    const values: Record<string, unknown> = { ...defaults[name](), ...inherited, ...(name === 'gyms' ? { id: gymId } : {}),
      ...('gymId' in columns ? { gymId } : {}), ...overrides };
    // A credential record has exactly one holder, both optional columns: with neither given, it gets a new member.
    if (name === 'credentialRecords' && values.memberId === undefined && values.staffProfileId === undefined)
      values.memberId = (await build(tx, 'members', gymId, {})).id;
    const property = (table: PgTable, columnName: string) => {
      const entry = Object.entries(getTableColumns(table)).find(([, column]) => column.name === columnName);
      if (!entry) throw new Error('Unknown factory column');
      return entry[0];
    };
    for (const fk of getTableConfig(table).foreignKeys) {
      const reference = fk.reference();
      const missing = reference.columns.filter((column) => values[property(table, column.name)] === undefined);
      if (!missing.some((column) => column.notNull)) continue;
      const targetName = bySqlName.get(getTableName(reference.foreignTable));
      if (!targetName) throw new Error('Missing factory dependency');
      const supplied: Record<string, unknown> = {};
      reference.columns.forEach((column, index) => {
        const value = values[property(table, column.name)];
        if (value !== undefined) supplied[property(reference.foreignTable, reference.foreignColumns[index]!.name)] = value;
      });
      const related = await build(tx, targetName, gymId, supplied);
      reference.columns.forEach((column, index) => {
        values[property(table, column.name)] = related[property(reference.foreignTable, reference.foreignColumns[index]!.name)];
      });
    }
    const [row] = await tx.insert(table as PgTable).values(values).returning();
    if (!row) throw new Error('Factory insert returned no row');
    return row;
  }
  return async function factory<K extends TableName>(table: K, gymId: string, overrides: Partial<Insert<K>> = {}): Promise<Row<K>> {
    return database.forGym(gymId, async (tx) => {
      // Fixtures insert system rows too (users, jobs, the gym itself), so the factory transaction also takes system context.
      await tx.execute(sql`select set_config('app.system', 'on', true)`);
      return await build(tx, table, gymId, overrides) as Row<K>;
    });
  };
}
