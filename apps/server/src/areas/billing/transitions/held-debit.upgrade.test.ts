// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { invoices, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- This upgrade fixture seeds the previous release's rows in its disposable database only.
import { openConnection } from '@plaingym/db/client';
// eslint-disable-next-line database/system-tables -- The upgrade test applies the real migrations to its isolated database.
import { migrateDatabase } from '@plaingym/db/migrate';
import { useUpgradeTestDatabase } from '@plaingym/db/testing/database-upgrade';
import { TestClock } from '../../../core/clock.js';
import { FakeJobs } from '../../../infra/jobs/index.js';
import { createMembersService } from '../../members/members.js';
import { createInvoiceTransitions } from './index.js';
import { systemContext } from './store.js';

const minute = 60_000, ahead = 30 * minute, behind = -30 * minute;

describe.each([
  // Every time is the app's; `created_at` is when the debit's transaction started.
  { from: '0088_website_designs', databaseTimes: false },
  // `created_at` and the erasure are the database's; only `recorded_at` is the app's.
  { from: '0093_stop_declaring_open_mat_columns', databaseTimes: true },
])('a debit in flight across the upgrade from $from', ({ from, databaseTimes }) => {
  const database = useUpgradeTestDatabase(from, { applySecurity: true });

  it('is ordered against its household\'s erasure, with the app\'s clock ahead or behind', async () => {
    // `debit`, `joined` and `erased` are real times, in minutes before the upgrade, and the app's clock is `skew` off the
    // database's. `after` erases the household's last member once upgraded.
    const cases = [
      { name: 'ahead, erased after the upgrade', skew: ahead, debit: 5, after: true, held: true },
      { name: 'behind, erased after the upgrade', skew: behind, debit: 5, after: true, held: true },
      { name: 'ahead, erased before the upgrade', skew: ahead, debit: 5, erased: 3, joined: 1, held: true },
      { name: 'behind, erased before the upgrade', skew: behind, debit: 5, erased: 3, joined: 1, held: true },
      { name: 'ahead, erased before the debit', skew: ahead, erased: 9, joined: 7, debit: 5, held: false },
      { name: 'behind, erased before the debit', skew: behind, erased: 9, joined: 7, debit: 5, held: false },
    ].map(item => ({ ...item, invoiceId: uuidv7(), householdId: uuidv7(), memberId: uuidv7() }));
    const gymId = uuidv7(), otherGymId = uuidv7(), context = systemContext(gymId), upgradedAt = Date.now();
    const maintenance = openConnection(database.maintenanceUrl, 1);
    try {
      for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Upgrade', ${id}, 'USD')`;
      for (const [index, { skew, debit, erased, joined, invoiceId, householdId, memberId }] of cases.entries()) {
        const real = (minutes: number) => new Date(upgradedAt - minutes * minute).toISOString();
        const app = (minutes: number) => new Date(upgradedAt - minutes * minute + skew).toISOString();
        const stored = databaseTimes ? real : app;
        const member = (id: string, createdAt: string, erasedAt: string | null) => maintenance.sql`insert into members
          (id, gym_id, household_id, first_name, last_name, created_at, anonymized_at)
          values (${id}, ${gymId}, ${householdId}, 'Test', 'Member', ${createdAt}::timestamptz, ${erasedAt}::timestamptz)`;
        await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
        await member(memberId, '2025-03-01T09:00:00Z', erased === undefined ? null : stored(erased));
        if (joined !== undefined) await member(uuidv7(), stored(joined), null);
        await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, period_starts_on, period_ends_on, amount_cents, currency)
          values (${invoiceId}, ${gymId}, ${householdId}, 'cycle', 'processing', ${index + 1}, '2026-12-01', '2026-12-01', '2027-01-01', 5000, 'USD')`;
        await maintenance.sql`insert into invoice_payment_intents (id, gym_id, invoice_id, payment_intent_id, kind, sequence, recorded_at, created_at)
          values (${uuidv7()}, ${gymId}, ${invoiceId}, ${'pi_' + invoiceId}, 'processing', 1, ${app(debit)}::timestamptz, ${real(debit)}::timestamptz)`;
      }
      await migrateDatabase(database.maintenanceUrl);
    } finally { await maintenance.close(); }

    const clock = new TestClock(new Date().toISOString());
    const members = createMembersService({ scope: database.forGym, clock });
    const transitions = createInvoiceTransitions({ scope: database.forGym, clock });
    const held: Record<string, boolean> = {};
    for (const { name, invoiceId, memberId, after } of cases) {
      if (after) await members.eraseMember(context, memberId, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
      const request = { invoiceId, paymentIntentId: 'pi_' + invoiceId, code: 'declined' as const };
      await expect(transitions.processingFailed(systemContext(otherGymId), request)).rejects.toMatchObject({ code: 'not_found' });
      expect(await transitions.processingFailed(context, request)).toMatchObject({ outcome: 'applied' });
      held[name] = (await database.forGym(gymId, tx => tx.select({ held: invoices.needsReview }).from(invoices).where(eq(invoices.id, invoiceId))))[0]!.held;
    }
    expect(held).toEqual(Object.fromEntries(cases.map(row => [row.name, row.held])));
  });
});
