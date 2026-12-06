// SPDX-License-Identifier: AGPL-3.0-only
import { asc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { erasureBillingEmailClears, erasureCustomerRedactions, erasureRedactionJobs } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0060_stripe_state', { applySecurity: true });

it('fills pending Stripe redactions, their daily check jobs and billing email clears from the audit rows, each in its own gym', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), home = uuidv7(), reused = uuidv7(), payer = uuidv7(), method = uuidv7();
  const maintenance = openConnection(database.maintenanceUrl, 1);
  let minute = 0;
  const at = () => new Date(Date.UTC(2026, 10, 1, 12, minute++)).toISOString();
  const audit = async (gym: string, action: string, targetType: string, targetId: string, values: { before?: object; after?: object } = {}) => {
    const id = uuidv7();
    await maintenance.sql`insert into audit_events (id, gym_id, created_at, actor_kind, action, target_type, target_id, before, after, occurred_at)
      values (${id}, ${gym}, ${at()}, 'system', ${action}, ${targetType}, ${targetId},
        ${values.before ? JSON.stringify(values.before) : null}::jsonb, ${values.after ? JSON.stringify(values.after) : null}::jsonb, ${at()})`;
    return id;
  };
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    for (const id of [home, reused, payer]) await maintenance.sql`insert into households (id, gym_id, name) values (${id}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into payment_methods (id, gym_id, household_id, processor_id, type) values (${method}, ${gymId}, ${payer}, 'pm_pad', 'acss_debit')`;
    const erased = (gym: string, household: string, customerId: string) => audit(gym, 'household.anonymized', 'household', household, { before: { stripeCustomerId: customerId } });
    const queued = (erasure: string, customerId: string, key?: string) => audit(gymId, 'members.erasure.redaction_queued', 'household', home,
      { after: { stripeCustomerId: customerId, erasure, ...key ? { key } : {} } });
    const onMarker = (action: string, marker: string, after: object) => audit(gymId, action, 'audit_event', marker, { after });

    // An erasure redacted after it; one still pending, with two jobs (the second queued again after its first's own linked skip).
    const redacted = await erased(gymId, home, 'cus_redacted');
    await audit(gymId, 'members.erasure.customer_redacted', 'gym', gymId, { after: { stripeCustomerId: 'cus_redacted' } });
    const pending = await erased(gymId, reused, 'cus_pending');
    const first = await queued(pending, 'cus_pending');
    await onMarker('members.erasure.customer_redaction_reset', first, { erasure: pending });
    await onMarker('members.erasure.customer_redaction_reset', first, { erasure: pending });
    const ownSkip = await onMarker('members.erasure.customer_redaction_skipped', first, { erasure: pending, reason: 'linked' });
    const second = await queued(pending, 'cus_pending', `redact-earlier:${pending}:${ownSkip}`);
    await onMarker('members.erasure.customer_redaction_abandoned', second, { erasure: pending });
    // The household was unlinked after that erasure: a card detach no longer falls back to its customer.
    await audit(gymId, 'billing.customer.unlinked', 'household', reused, { after: { customerId: null, reason: 'unreadable' } });
    // A job released by a gym-wide linked skip written after it, and one whose job went missing.
    const shared = await erased(gymId, home, 'cus_shared');
    const released = await queued(shared, 'cus_shared'), missing = await queued(shared, 'cus_shared');
    const gymSkip = await audit(gymId, 'members.erasure.customer_redaction_skipped', 'gym', gymId, { after: { stripeCustomerId: 'cus_shared', reason: 'linked' } });
    await onMarker('members.erasure.customer_redaction_skipped', missing, { erasure: shared, reason: 'missing_job' });
    // A marker from before markers named their erasure covers only the erasures before it.
    await erased(gymId, home, 'cus_legacy');
    await audit(gymId, 'members.erasure.redaction_queued', 'household', home, { after: { stripeCustomerId: 'cus_legacy' } });
    const later = await erased(gymId, home, 'cus_legacy');
    // A malformed customer ID, and another gym's erasure.
    await erased(gymId, home, '../cus_x');
    const foreign = await erased(otherGymId, uuidv7(), 'cus_foreign');
    // A billing email clear with an outcome, a later match, a reset and a retired method; and an abandoned one.
    const erasure = uuidv7(), abandonedErasure = uuidv7();
    const clear = await audit(gymId, 'members.erasure.billing_email_queued', 'household', payer, { after: { erasure } });
    await audit(gymId, 'members.erasure.billing_email_no_match', 'household', payer, { after: { stripeCustomerId: 'cus_payer', erasure } });
    await audit(gymId, 'billing.card.revoked', 'payment_method', method, { after: { reason: 'notice_email_erased', erasure } });
    await audit(gymId, 'members.erasure.billing_email_cleared', 'household', payer, { after: { stripeCustomerId: 'cus_payer', erasure } });
    await onMarker('members.erasure.billing_email_reset', clear, { erasure });
    const gone = await audit(gymId, 'members.erasure.billing_email_queued', 'household', payer, { after: { erasure: abandonedErasure } });
    await onMarker('members.erasure.billing_email_abandoned', gone, { erasure: abandonedErasure });
    // A marker whose erasure has the right length but no UUID's shape is passed over, not cast (which would stop the upgrade).
    await audit(gymId, 'members.erasure.billing_email_queued', 'household', payer, { after: { erasure: 'f'.repeat(36) } });
    const audits = await maintenance.sql`select count(*)::int as n from audit_events`;

    await migrateDatabase(database.maintenanceUrl);
    // The audit rows stay as history.
    expect(await maintenance.sql`select count(*)::int as n from audit_events`).toEqual(audits);
    const time = async (id: string) => new Date((await maintenance.sql<{ created_at: Date | string }[]>`select created_at from audit_events where id = ${id}`)[0]!.created_at);
    const erasures = await database.forGym(gymId, tx => tx.select().from(erasureCustomerRedactions).orderBy(asc(erasureCustomerRedactions.createdAt)));
    expect(erasures.map(row => ({ id: row.id, household: row.householdId, customer: row.stripeCustomerId, redacted: row.redactedAt !== null, ended: row.linkEndedAt !== null })))
      .toEqual([
        // The household's later erasure ended the first one's link.
        { id: redacted, household: home, customer: 'cus_redacted', redacted: true, ended: true },
        { id: pending, household: reused, customer: 'cus_pending', redacted: false, ended: true },
        { id: shared, household: home, customer: 'cus_shared', redacted: false, ended: true },
        { id: later, household: home, customer: 'cus_legacy', redacted: false, ended: true },
      ]);
    expect(erasures[0]!.createdAt).toEqual(await time(redacted));
    const jobs = await database.forGym(gymId, tx => tx.select().from(erasureRedactionJobs).orderBy(asc(erasureRedactionJobs.id)));
    expect(jobs.map(row => ({ id: row.id, erasure: row.erasureId, key: row.jobKey, reason: row.endedReason, released: row.releasedBy, resets: row.resets })))
      .toEqual([
        { id: first, erasure: pending, key: `redact-earlier:${pending}`, reason: 'linked', released: ownSkip, resets: 2 },
        { id: second, erasure: pending, key: `redact-earlier:${pending}:${ownSkip}`, reason: 'abandoned', released: null, resets: 0 },
        { id: released, erasure: shared, key: `redact-earlier:${shared}`, reason: 'linked', released: gymSkip, resets: 0 },
        // The gym-wide skip written after it ended and released it before its job went missing.
        { id: missing, erasure: shared, key: `redact-earlier:${shared}`, reason: 'linked', released: gymSkip, resets: 0 },
      ]);
    const clears = await database.forGym(gymId, tx => tx.select().from(erasureBillingEmailClears).orderBy(asc(erasureBillingEmailClears.id)));
    expect(clears.map(row => ({ id: row.id, erasure: row.erasureId, household: row.householdId, cleared: row.clearedAt !== null, noMatch: row.noMatchAt !== null,
      skipped: row.skippedAt, missing: row.missingAt, abandoned: row.abandonedAt !== null, retired: row.retiredAt !== null, resets: row.resets }))).toEqual([
      { id: clear, erasure, household: payer, cleared: true, noMatch: true, skipped: null, missing: null, abandoned: false, retired: true, resets: 1 },
      { id: gone, erasure: abandonedErasure, household: payer, cleared: false, noMatch: false, skipped: null, missing: null, abandoned: true, retired: false, resets: 0 },
    ]);
    // Each gym reads only its own rows.
    expect((await database.forGym(otherGymId, tx => tx.select().from(erasureCustomerRedactions))).map(row => row.id)).toEqual([foreign]);
    expect(await database.forGym(otherGymId, tx => tx.select().from(erasureRedactionJobs))).toEqual([]);
    expect(await database.forGym(otherGymId, tx => tx.select().from(erasureBillingEmailClears))).toEqual([]);
    // A customer ID that isn't a Stripe one is refused, as is a pending redaction without its customer.
    await expect(maintenance.sql`insert into erasure_customer_redactions (id, gym_id, household_id, stripe_customer_id)
      values (${uuidv7()}, ${gymId}, ${home}, '../cus_x')`).rejects.toMatchObject({ code: '23514' });
    await expect(maintenance.sql`insert into erasure_customer_redactions (id, gym_id, household_id) values (${uuidv7()}, ${gymId}, ${home})`)
      .rejects.toMatchObject({ code: '23514' });
  } finally { await maintenance.close(); }
});
