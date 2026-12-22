// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encryptedFields, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
// eslint-disable-next-line database/system-tables -- Schema metadata only: compare the reviewed export projections with their Drizzle columns.
import { getTableColumns } from 'drizzle-orm';
import { exportDatasets } from '@plaingym/shared/contracts';
import { exportCatalog } from './export.catalog.js';
const root = new URL('../../../../../', import.meta.url);
const database = useTestDatabase(), factory = createFactories(database);
describe('export schema coverage and secret exclusions', () => {
  it('exports every credential table, restricted types included, only for the requested gym and cutoff', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    for (const [table, name] of [['credentialTypes', 'credential_types'], ['credentialTypeClassTags', 'credential_type_class_tags'],
      ['credentialRecords', 'credential_records'], ['credentialReminderSends', 'credential_reminder_sends'],
      ['credentialSettings', 'credential_settings']] as const) {
      const own = await factory(table, gymA), foreign = await factory(table, gymB);
      expect(exportDatasets).toContain(name);
      const rows = await exportCatalog[name].page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'));
      expect(rows).toContainEqual(expect.objectContaining({ id: own.id, gym_id: gymA }));
      expect(rows.some(row => row.id === foreign.id || row.gym_id !== gymA)).toBe(false);
      // Every column but the import run that wrote a record, which stays on the server.
      expect(Object.keys(exportCatalog[name].columns).sort()).toEqual(Object.values(getTableColumns(exportCatalog[name].table)).map(c => c.name)
        .filter(column => column !== 'import_run_id').sort());
      expect(await exportCatalog[name].page(database.forGym, gymA, new Date(0))).toEqual([]);
    }
    const restricted = await factory('credentialTypes', gymA, { restricted: true });
    const rows = await exportCatalog.credential_types.page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'));
    expect(rows).toContainEqual(expect.objectContaining({ id: restricted.id, restricted: true }));
  });
  it('exports all discount catalog, plan and snapshot fields only for the requested gym and cutoff', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    for (const [table, name] of [['discounts', 'discounts'], ['discountPlans', 'discount_plans'],
      ['membershipDiscounts', 'membership_discounts']] as const) {
      const own = await factory(table, gymA), foreign = await factory(table, gymB);
      expect(exportDatasets).toContain(name);
      const rows = await exportCatalog[name].page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'));
      expect(rows).toContainEqual(expect.objectContaining({ id: own.id, gym_id: gymA }));
      expect(rows.some(row => row.id === foreign.id || row.gym_id !== gymA)).toBe(false);
      expect(Object.keys(exportCatalog[name].columns).sort()).toEqual(Object.values(getTableColumns(exportCatalog[name].table)).map(c => c.name).sort());
      expect(await exportCatalog[name].page(database.forGym, gymA, new Date(0))).toEqual([]);
    }
  });
  it('exports lead details and contact history only from the requested gym and cutoff', async () => {
    const gymA = uuidv7(), gymB = uuidv7(), now = new Date('2026-11-10T12:00:00Z');
    await factory('gyms', gymA); await factory('gyms', gymB);
    const lead = await factory('leads', gymA, { source: 'phone', stage: 'lost', lostAt: now, lostReason: 'No time',
      nextFollowUpOn: '2026-11-15', lastContactedAt: now, trialAttendedAt: now, wonAt: now });
    const contact = await factory('leadContacts', gymA, { leadId: lead.id, occurredAt: now, channel: 'call', note: 'Call next week' });
    await factory('leadContacts', gymB);
    const cutoff = new Date('2099-01-01T00:00:00Z');
    expect(await exportCatalog.leads.page(database.forGym, gymA, cutoff)).toEqual([{
      id: lead.id, gym_id: gymA, created_at: lead.createdAt, member_id: lead.memberId, source: 'phone', stage: 'lost',
      lost_reason: 'No time', next_follow_up_on: '2026-11-15', last_contacted_at: now, trial_attended_at: now,
      won_at: now, lost_at: now, revision: 1, language: null,
    }]);
    expect(await exportCatalog.lead_contacts.page(database.forGym, gymA, cutoff)).toEqual([{
      id: contact.id, gym_id: gymA, created_at: contact.createdAt, lead_id: lead.id, occurred_at: now,
      channel: 'call', note: 'Call next week', created_by: contact.createdBy,
    }]);
    for (const name of ['leads', 'lead_contacts'] as const)
      expect(await exportCatalog[name].page(database.forGym, gymA, new Date(0))).toEqual([]);
  });
  it('exports all four pack datasets and member credit history only for the requested gym', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    for (const [table, name] of [['classPacks', 'class_packs'], ['classPackTaxRates', 'class_pack_tax_rates'],
      ['classPackSales', 'class_pack_sales'], ['classCreditEntries', 'class_credit_entries']] as const) {
      const own = await factory(table, gymA), foreign = await factory(table, gymB);
      const rows = await exportCatalog[name].page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'));
      expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ id: own.id, gym_id: gymA })]));
      expect(rows.some(row => row.id === foreign.id || row.gym_id !== gymA)).toBe(false);
      expect(await exportCatalog[name].page(database.forGym, gymA, new Date(0))).toEqual([]);
    }
    const [entry] = await exportCatalog.class_credit_entries.page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'));
    expect(entry).toMatchObject({ kind: 'adjust', credits: 10, reason: 'Test adjustment', member_id: expect.any(String), adjustment_id: expect.any(String) });
  });
  it('exports every private lesson table with all of its columns, only for the requested gym and cutoff', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    for (const [table, name] of [['privateLessonTypes', 'private_lesson_types'], ['privateLessonTypeTaxRates', 'private_lesson_type_tax_rates'],
      ['privateInstructors', 'private_instructors'], ['privateInstructorRates', 'private_instructor_rates'],
      ['privateAvailabilityWindows', 'private_availability_windows'], ['privateTimeOff', 'private_time_off'],
      ['privateBookings', 'private_bookings'], ['privateBookingRefunds', 'private_booking_refunds'],
      ['privateLessonPacks', 'private_lesson_packs'], ['privateLessonPackTaxRates', 'private_lesson_pack_tax_rates'],
      ['privateLessonPackSales', 'private_lesson_pack_sales'], ['privateCreditEntries', 'private_credit_entries']] as const) {
      const own = await factory(table, gymA), foreign = await factory(table, gymB);
      expect(exportDatasets).toContain(name);
      const rows = await exportCatalog[name].page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'));
      expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ id: own.id, gym_id: gymA })]));
      expect(rows.some(row => row.id === foreign.id || row.gym_id !== gymA)).toBe(false);
      expect(Object.keys(exportCatalog[name].columns).sort()).toEqual(Object.values(getTableColumns(exportCatalog[name].table)).map(c => c.name).sort());
      expect(await exportCatalog[name].page(database.forGym, gymA, new Date(0))).toEqual([]);
    }
  });
  it('exports class cover requests with every column, only for the requested gym and cutoff', async () => {
    const gymA = uuidv7(), gymB = uuidv7(), resolvedAt = new Date('2026-11-10T12:00:00Z');
    await factory('gyms', gymA); await factory('gyms', gymB);
    const coveredBy = (await factory('staffProfiles', gymA)).id;
    const own = await factory('classCoverRequests', gymA, { note: 'Away at a seminar', status: 'covered', coveredBy, resolvedAt });
    await factory('classCoverRequests', gymB);
    expect(exportDatasets).toContain('class_cover_requests');
    const columns = exportCatalog.class_cover_requests.columns;
    expect(Object.keys(columns).sort()).toEqual(Object.values(getTableColumns(exportCatalog.class_cover_requests.table)).map(c => c.name).sort());
    expect(Object.keys(columns).sort()).toEqual(['covered_by', 'created_at', 'gym_id', 'id', 'note', 'requested_by', 'resolved_at', 'session_id', 'status']);
    expect(await exportCatalog.class_cover_requests.page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'))).toEqual([{
      id: own.id, gym_id: gymA, created_at: own.createdAt, session_id: own.sessionId, requested_by: own.requestedBy,
      note: 'Away at a seminar', status: 'covered', covered_by: coveredBy, resolved_at: resolvedAt,
    }]);
    expect(await exportCatalog.class_cover_requests.page(database.forGym, gymA, new Date(0))).toEqual([]);
  });
  it('exports a member\'s leaderboard photo opt-in beside the hide flag, and the board\'s style and photo switch', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    const member = await factory('members', gymA, { leaderboardHidden: true, leaderboardPhoto: true });
    await factory('members', gymB, { leaderboardPhoto: true });
    const settings = await factory('displaySettings', gymA, { leaderboardStyle: 'race', leaderboardPhotos: false });
    await factory('displaySettings', gymB, { leaderboardStyle: 'pips' });
    const cutoff = new Date('2099-01-01T00:00:00Z');
    expect(await exportCatalog.members.page(database.forGym, gymA, cutoff)).toEqual([
      expect.objectContaining({ id: member.id, leaderboard_hidden: true, leaderboard_photo: true })]);
    expect(await exportCatalog.display_settings.page(database.forGym, gymA, cutoff)).toEqual([
      expect.objectContaining({ id: settings.id, leaderboard_style: 'race', leaderboard_photos: false })]);
  });
  it('exports announcement history and member consent only for the requested gym', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    const announcement = await factory('announcements', gymA);
    const optOut = await factory('announcementOptOuts', gymA);
    await factory('announcementRecipients', gymA, { announcementId: announcement.id });
    await factory('announcements', gymB); await factory('announcementOptOuts', gymB);
    const cutoff = new Date('2099-01-01T00:00:00Z');
    expect(await exportCatalog.announcements.page(database.forGym, gymA, cutoff)).toEqual([{
      id: announcement.id, gym_id: gymA, created_at: announcement.createdAt, created_by: announcement.createdBy,
      subject: announcement.subject, body: announcement.body, audience: announcement.audience,
      recipient_count: announcement.recipientCount, status: announcement.status, completed_at: announcement.completedAt,
      sms_body: announcement.smsBody, sms_recipient_count: announcement.smsRecipientCount, sms_sent: announcement.smsSent,
      sms_failed: announcement.smsFailed, sms_skipped: announcement.smsSkipped, sms_scheduled_for: announcement.smsScheduledFor, sms_completed_at: announcement.smsCompletedAt,
    }]);
    expect(await exportCatalog.announcement_opt_outs.page(database.forGym, gymA, cutoff)).toEqual([{
      id: optOut.id, gym_id: gymA, created_at: optOut.createdAt, member_id: optOut.memberId,
    }]);
    expect(await exportCatalog.announcements.page(database.forGym, gymA, new Date(0))).toEqual([]);
    expect(exportDatasets).not.toContain('announcement_recipients');
  });
  it('exports both waiver formats and retired PDF references only for the requested gym', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    const document = { documentKey: `${gymA}/waivers/templates/${uuidv7()}.pdf`, documentHash: 'a'.repeat(64), documentPages: 2, documentBytes: 1024 };
    const text = await factory('waiverTemplates', gymA, { body: 'Original text terms.' });
    const pdf = await factory('waiverTemplates', gymA, { body: '', ...document, retiredAt: new Date('2026-11-01T00:00:00Z') });
    await factory('waiverTemplates', gymB, { body: '', ...document, documentKey: `${gymB}/waivers/templates/${uuidv7()}.pdf` });
    const rows = await exportCatalog.waiver_templates.page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'));
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: text.id, body: text.body, document_key: null, document_hash: null, document_pages: null, document_bytes: null }),
      expect.objectContaining({ id: pdf.id, body: '', document_key: document.documentKey, document_hash: document.documentHash,
        document_pages: document.documentPages, document_bytes: document.documentBytes, retired_at: pdf.retiredAt }),
    ]));
  });
  it('exports annual anniversaries and processor timestamps from PostgreSQL only for the requested gym', async () => {
    const gymA = uuidv7(), gymB = uuidv7(), processorCreatedAt = new Date('2026-10-01T12:00:00Z');
    await factory('gyms', gymA); await factory('gyms', gymB);
    const membership = await factory('memberships', gymA, { interval: 'annual', startsOn: '2024-02-29', anniversaryOn: '2024-02-29' });
    const card = await factory('paymentMethods', gymA, { processorCreatedAt });
    await factory('memberships', gymB); await factory('paymentMethods', gymB);
    const cutoff = new Date('2099-01-01T00:00:00Z');
    expect(await exportCatalog.memberships.page(database.forGym, gymA, cutoff)).toEqual([
      expect.objectContaining({ id: membership.id, anniversary_on: '2024-02-29' }),
    ]);
    expect(await exportCatalog.payment_methods.page(database.forGym, gymA, cutoff)).toEqual([
      expect.objectContaining({ id: card.id, processor_created_at: processorCreatedAt, type: 'card' }),
    ]);
  });
  it('exports a bank method and the processing timestamp of its debit attempt', async () => {
    const gymId = uuidv7(), processingAt = new Date('2026-10-01T12:00:00Z');
    await factory('gyms', gymId);
    const bank = await factory('paymentMethods', gymId, { processorId: 'pm_bank', type: 'us_bank_account',
      brand: null, bankName: 'Test bank', mandateId: 'mandate_fixture' });
    const attempt = await factory('paymentAttempts', gymId, { status: 'processing', processingAt, savedPaymentMethod: bank.processorId });
    const cutoff = new Date('2099-01-01T00:00:00Z');
    expect(await exportCatalog.payment_methods.page(database.forGym, gymId, cutoff)).toEqual([
      expect.objectContaining({ id: bank.id, type: 'us_bank_account', bank_name: 'Test bank', mandate_id: 'mandate_fixture' }),
    ]);
    expect(await exportCatalog.payment_attempts.page(database.forGym, gymId, cutoff)).toEqual([
      expect.objectContaining({ id: attempt.id, status: 'processing', processing_at: processingAt }),
    ]);
  });
  it('exports the scheduled plan switch, the override reason and each line plan only for the requested gym', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    const plan = await factory('plans', gymA);
    const membership = await factory('memberships', gymA, { scheduledPlanId: plan.id, scheduledAmountCents: 9000,
      scheduledInterval: 'annual', scheduledOn: '2026-12-01', switchOverrideReason: 'Moving away' });
    const line = await factory('invoiceLineItems', gymA, { kind: 'membership', planId: plan.id, billedUnitAmountCents: 10_000 });
    const plain = await factory('invoiceLineItems', gymA);
    await factory('memberships', gymB); await factory('invoiceLineItems', gymB, { kind: 'membership', planId: (await factory('plans', gymB)).id });
    const cutoff = new Date('2099-01-01T00:00:00Z');
    expect(await exportCatalog.memberships.page(database.forGym, gymA, cutoff)).toEqual([expect.objectContaining({
      id: membership.id, scheduled_plan_id: plan.id, scheduled_amount_cents: 9000, scheduled_interval: 'annual',
      scheduled_on: '2026-12-01', switch_override_reason: 'Moving away',
    })]);
    const lines = await exportCatalog.invoice_line_items.page(database.forGym, gymA, cutoff);
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: line.id, kind: 'membership', plan_id: plan.id, billed_unit_amount_cents: 10_000, billed_discount: null }),
      expect.objectContaining({ id: plain.id, kind: 'charge', plan_id: null, billed_unit_amount_cents: null, billed_discount: null }),
    ]));
  });
  it('exports what a lost dispute reversed and the invoice that collects it again, only for the requested gym', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA); await factory('gyms', gymB);
    const household = await factory('households', gymA);
    const reversed = await factory('invoices', gymA, { householdId: household.id, status: 'paid', number: 1, amountCents: 1000, reversedCents: 700 });
    const again = await factory('invoices', gymA, { householdId: household.id, kind: 'one_off', amountCents: 700, collectsInvoiceId: reversed.id });
    await factory('invoices', gymB, { status: 'paid', number: 1, reversedCents: 100 });
    const rows = await exportCatalog.invoices.page(database.forGym, gymA, new Date('2099-01-01T00:00:00Z'));
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: reversed.id, status: 'paid', amount_cents: 1000, reversed_cents: 700, collects_invoice_id: null }),
      expect.objectContaining({ id: again.id, kind: 'one_off', amount_cents: 700, reversed_cents: 0, collects_invoice_id: reversed.id }),
    ]));
  });
  it('accounts for every schema column with an explicit safe projection or exclusion', () => {
    const excluded: Partial<Record<keyof typeof exportCatalog, readonly string[]>> = {
      // The kiosk's wrong-PIN count, its time and the lock are short-lived check-in security state, not gym data.
      households: ['pin_hash', 'pin_failed_count', 'pin_locked_until', 'pin_failed_at'],
      // The folded lookup values are generated from last_name and email, which are already exported.
      members: ['checkin_code_version', 'checkin_code_hash', 'last_name_folded', 'email_folded', 'email_address'],
      kiosk_devices: ['token_hash'],
      // The display link's token opens the gym's display pages, so it stays on the server.
      display_settings: ['link_token'],
      signed_links: ['token_hash'],
      // The reserving retry job's ID names a row in this install's job queue, not gym data.
      payment_attempts: ['error', 'reserved_job_id'],
      audit_events: ['before', 'after'],
      email_outbox: ['subject', 'html', 'text'],
      sms_outbox: ['body'],
      // A client's send idempotency generation is install-local delivery state, not portable announcement history.
      announcements: ['send_generation'],
      // The import run that wrote a record names install-local run state; runs aren't exported.
      credential_records: ['import_run_id'],
    };
    for (const name of Object.keys(exportCatalog) as (keyof typeof exportCatalog)[]) {
      const dataset = exportCatalog[name], omitted = excluded[name] ?? [];
      const schema = Object.values(getTableColumns(dataset.table));
      expect(Object.keys(dataset.columns).sort(), name).toEqual(schema.map(column => column.name).filter(column => !omitted.includes(column)).sort());
      for (const column of omitted) expect(schema.some(field => field.name === column), name + '.' + column).toBe(true);
      for (const [key, column] of Object.entries(dataset.columns)) {
        expect(key).toBe(column.name);
        expect(schema).toContain(column);
      }
    }
    // How a household pays moves with the gym's data.
    expect(Object.keys(exportCatalog.households.columns)).toContain('collection');
  });
  it('covers every domain table and every contract dataset exactly once', () => {
    const schemaRoot = new URL('packages/db/src/schema/', root);
    const systemSource = readFileSync(new URL('packages/db/system-tables.mjs', root), 'utf8');
    const systemNames = new Set([...systemSource.matchAll(/"name": "([^"]+)"/g)].map((match) => match[1]));
    const tableNames = readdirSync(schemaRoot).filter((file) => file.endsWith('.ts')).flatMap((file) =>
      [...readFileSync(new URL(file, schemaRoot), 'utf8').matchAll(/pgTable\(['"]([^'"]+)['"]/g)].map((match) => match[1]!));
    expect(tableNames.length).toBeGreaterThan(exportDatasets.length);
    // Operational run state has its own retention deadline; it is not a portable gym dataset. Email and SMS send state
    // only guards this install's job keys and sends. Billing's follow-up rows drive this install's jobs, its payment
    // processor, webhook, signed-link session and restore state tracks this install's own processor calls and restores,
    // a public request's ID only lets a repeated submission find its member, and Stripe state (mode switches, disconnects,
    // expired Checkout sessions, customer links and creations, disputes, imported payment methods) is this install's processing state for the gym's Stripe account.
    // Erasure cleanup state guards this install's redaction jobs at the provider, and keeps erased customer IDs no export
    // should carry. Once-only markers guard this install's own cleanups, and the catch-up marks say how far this install
    // has read its own audit rows.
    const runState = new Set(['import_runs', 'import_chunks', 'export_runs', 'email_deliveries', 'sms_deliveries', 'sms_daily_usage', 'sms_opted_out_numbers', 'announcement_recipients', 'announcement_sms_recipients',
      'billing_transition_effects', 'public_requests', 'invoice_payment_intents', 'unsaved_payment_methods', 'stripe_event_recovery', 'signed_link_sessions', 'gym_restores',
      'gym_stripe_states', 'stripe_disconnects', 'expired_checkout_sessions', 'household_stripe_customers', 'stripe_customer_creations', 'invoice_dispute_records', 'dispute_reversal_entries', 'payment_method_imports',
      'erasure_customer_redactions', 'erasure_redaction_jobs', 'erasure_billing_email_clears', 'gym_markers', 'audit_catchup_marks']);
    expect(tableNames.filter((name) => !systemNames.has(name) && !runState.has(name)).sort()).toEqual(Object.keys(exportCatalog).sort());
    expect(Object.keys(exportCatalog).sort()).toEqual([...exportDatasets].sort());
  });
  it('never selects an encrypted field, credential hash, opaque audit payload or email body', () => {
    for (const [name, dataset] of Object.entries(exportCatalog)) {
      expect(name).not.toMatch(/^auth_|^(gyms|gym_domains|jobs|backup_runs|stripe_events)$/);
      for (const column of Object.values(dataset.columns)) {
        expect(encryptedFields.some((field) => field.table === name && field.column === column.name)).toBe(false);
        expect(column.name).not.toMatch(/encrypted|password|pin_hash|token_hash|checkin_code/);
      }
    }
    expect(Object.keys(exportCatalog.audit_events.columns)).not.toEqual(expect.arrayContaining(['before', 'after']));
    expect(Object.keys(exportCatalog.email_outbox.columns)).not.toEqual(expect.arrayContaining(['html', 'text']));
  });
  it('keeps the occurrence key, so a moved class session stays distinct from its original date', () => {
    expect(exportCatalog.class_sessions.columns).toHaveProperty('occurrence_starts_at.name', 'occurrence_starts_at');
  });
});
