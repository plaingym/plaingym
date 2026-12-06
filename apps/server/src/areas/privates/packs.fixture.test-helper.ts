// SPDX-License-Identifier: AGPL-3.0-only
import { vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, classCreditEntries, privateCreditEntries, uuidv7 } from '@plaingym/db';
import type { useTestDatabase } from '@plaingym/db/testing/database';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createMembershipService } from '../billing/memberships.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { createTransitionEffects } from '../billing/transitions/effects.js';
import type { StaffNotice, TransitionNotice } from '../billing/transitions/notifications.js';
import type { TransitionEffect } from '../billing/transitions/store.js';
import { readEffects, type EffectFilter } from '../billing/transitions/effects.test-helper.js';
import { privatesFixture } from './fixture.test-helper.js';
import { createPrivatePackCredits } from './packs.credits.js';
import { createPrivatePackSalesService } from './packs.sales.js';

type Database = ReturnType<typeof useTestDatabase>;

/**
 * A gym with private lessons on, one lesson type, a member and a pack of `lessons` for `amountCents`, a sale service, the
 * invoice transitions, and their effects with the pack grant as `afterInvoicePaid`, as the runtime runs them.
 */
export async function packsFixture(database: Database, options: { timezone?: string; amountCents?: number; lessons?: number;
  expiryDays?: number | null; now?: string; taxMillionths?: number } = {}) {
  const { timezone = 'UTC', amountCents = 35000, lessons = 5, expiryDays = null, now = '2027-03-01T17:00:00Z' } = options;
  // The gym's currency is USD, as the factories' default.
  const f = await privatesFixture(database, { timezone });
  const clock = new TestClock(now), settings = createGymSettingsAccessor({ scope: database.forGym });
  const pack = await f.factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, amountCents, lessons, expiryDays });
  const tax = options.taxMillionths === undefined ? undefined
    : await f.factory('taxRates', f.gymId, { rateMillionths: options.taxMillionths, inclusive: false });
  if (tax) await f.factory('privateLessonPackTaxRates', f.gymId, { packId: pack.id, taxRateId: tax.id });
  const user = await f.factory('authUser', f.gymId);
  const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: user.id } };
  const base = { scope: database.forGym, clock, settings };
  const transitions = createInvoiceTransitions(base), credits = createPrivatePackCredits(base);
  const sales = createPrivatePackSalesService({ ...base, transitions });
  const provider = new FakePayments(f.gymId, clock);
  const afterInvoicePaid = vi.fn((gymId: string, invoiceId: string) => credits.grant(gymId, invoiceId));
  const notifications = { receipt: vi.fn(async (_notice: TransitionNotice) => {}), dunning: vi.fn(async (_notice: TransitionNotice) => {}),
    staffNotice: vi.fn(async (_notice: StaffNotice) => {}) };
  const effects = createTransitionEffects({ ...base, jobs: new FakeJobs(clock), transitions, memberships: createMembershipService(base),
    payments: async () => provider, notifications, retry: vi.fn(async () => {}), afterInvoicePaid });
  const job = { jobId: uuidv7(), gymId: f.gymId, timezone, clock, attempt: 1 };
  /** Runs every recorded effect of a kind, as the effect job would. */
  async function run(kind: TransitionEffect['kind']) {
    for (const row of await readEffects(database.forGym, f.gymId, { kind })) await effects.run(row.id, job);
  }
  /** The gym's recorded effects, in the order they were created. */
  const recordedEffects = (filter: EffectFilter = {}) => readEffects(database.forGym, f.gymId, filter);
  const sell = (input: { memberId?: string; dueOn?: string } = {}) =>
    sales.sell(context, pack.id, { memberId: input.memberId ?? f.member.id, dueOn: input.dueOn ?? '2027-03-01' });
  const pay = (invoiceId: string, amount: number, paidAt = clock.now().toISOString(), paymentId = uuidv7()) =>
    transitions.manualPayment(context, { invoiceId, paymentId, amountCents: amount, currency: 'USD', paidAt, method: 'cash' as const })
      .then(() => paymentId);
  const refund = (invoiceId: string, paymentId: string, amount: number) => transitions.refund(context,
    { invoiceId, paymentId, refundId: uuidv7(), amountCents: amount, currency: 'USD', status: 'succeeded' as const });
  const ledger = () => database.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.memberId, f.member.id)));
  const classLedger = () => database.forGym(f.gymId, tx => tx.select().from(classCreditEntries));
  const audits = (action: string) => database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, action)));
  return { ...f, clock, settings, pack, tax, user, context, base, transitions, credits, sales, effects, notifications, afterInvoicePaid, run, sell, pay,
    refund, ledger, classLedger, audits, recordedEffects };
}
export type PacksFixture = Awaited<ReturnType<typeof packsFixture>>;
