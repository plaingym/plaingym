// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, asc, eq } from 'drizzle-orm';
import { auditEvents, households, householdStripeCustomers, invoices, linkCampaigns, members, signedLinks, stripeCustomerCreations, uuidv7,
  writeAudit } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, createTranslator, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import { linksContracts, type CreateLinkCampaignRequest } from '@plaingym/shared/contracts';
import { isInTransaction } from '@plaingym/shared/transaction';
import { TestClock } from '../../core/clock.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { areaContributions } from '../../core/registry-areas.js';
import { createApp } from '../../app.js';
import { authorize } from '../staff/auth.permissions.js';
import { DeliveryError, FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { createSignedLinkCheckout } from '../billing/signed-link-checkout.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { registerBillingWebhookHandlers } from '../billing/webhooks/handlers/index.js';
import type { WebhookHandler } from '../billing/webhooks/inbox.js';
import { createCustomersService } from '../billing/customers.js';
import { createGoLiveService } from '../settings/go-live.js';
import { createSettingsService } from '../settings/settings.js';
import { createSignedLinksService } from './service.js';
import { createCampaignsService, configureCampaigns, campaignPublishJob, campaignSendJob } from './campaigns.js';
import { createWaiversService } from '../waivers/waivers.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { configureLinkPages } from '../../public/links/links.routes.js';
import { createCampaignRoutes } from './campaigns.routes.js';
import { createCampaignJobs } from './campaigns.jobs.js';
import { campaignCustomerHolds, matchCampaignCustomer } from './campaigns.customers.js';
import type { SignedLinkDelivery } from './service.delivery.js';
import campaignMessages from '../../../../../locales/en/links/campaigns.json' with { type: 'json' };

const db = useTestDatabase(), factory = createFactories(db);
const origin = 'https://gym.example.test';
const messages = JSON.parse(await readFile(new URL('../../../../../locales/en/links/service.json', import.meta.url), 'utf8')) as Record<string, string>;
async function fixture(currency = 'USD') {
  const gymId = uuidv7(), clock = new TestClock('2026-10-26T12:00:00Z');
  await factory('gyms', gymId, { memberEmailsEnabled: true, billingEnabled: true, timezone: 'America/Los_Angeles', currency });
  const household = await factory('households', gymId, { email: 'payer@example.test' });
  const member = await factory('members', gymId, { householdId: household.id, email: household.email });
  const user = await factory('authUser', gymId);
  const provider = new FakePayments(gymId, clock), jobs = new FakeJobs(clock), email = new FakeEmail();
  const paymentsFor = vi.fn(async () => { expect(isInTransaction()).toBe(false); return provider; });
  const prepare = vi.fn(async (id: string) => {
    expect(isInTransaction()).toBe(false);
    return { gymId: id, gymName: 'Test Gym', origin, email, memberEmailsEnabled: true, t: createTranslator({ 'links/service': messages, 'links/campaigns': campaignMessages }) };
  });
  const delivery: SignedLinkDelivery = { prepare };
  const service = createCampaignsService({ scope: db.forGym, clock, jobs, delivery, paymentsFor });
  const links = createSignedLinksService({ scope: db.forGym, clock });
  createServerRegistry({ jobs: createCampaignJobs(() => service) }).registerJobs(jobs, new Set());
  const context = { gymId, actor: { kind: 'system' as const } };
  const input = (purpose: 'onboarding' | 'update_card' = 'update_card'): Extract<CreateLinkCampaignRequest, { purpose: 'onboarding' | 'update_card' }> => ({ name: 'Collect cards', purpose,
    expiresAt: '2026-11-26T12:00:00Z', reminderSchedule: [3, 7], recipients: [{ householdId: household.id }] });
  async function campaign(purpose: 'onboarding' | 'update_card' = 'update_card') {
    const created = await service.create(context, input(purpose));
    const recipient = (await service.recipients(gymId, created.campaign.id)).data[0]!;
    return { ...created, link: recipient.link };
  }
  const staff = (role: StaffRole = 'owner'): Principal => ({ kind: 'staff', gymId, userId: user.id, roles: [role] });
  function server(principal: Principal = staff(), resolvedGym = gymId) {
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (c, next) => {
      c.set('context', { requestId: 'campaign-test', gym: { gymId: resolvedGym, timezone: 'America/Vancouver', enabledModules: new Set() }, principal, clock });
      await next();
    });
    app.onError((error, c) => c.json(errorResponse(error, 'campaign-test'), error instanceof AppError ? error.status : 500));
    createServerRegistry({ routes: createCampaignRoutes(() => service) }).mount(app, authorize, new Set());
    return app;
  }
  async function drain() { for (let n = 0; n < 50 && await jobs.runNext(); n++); }
  const token = () => email.messages.at(-1)!.text.match(/\/l\/([A-Za-z0-9_-]+)/)![1]!;
  const goLive = createGoLiveService({ scope: db.forGym, clock, smtpConfigured: async () => true });
  async function emailSwitch(memberEmailsEnabled: boolean) {
    await goLive.update(context, { revision: (await goLive.checklist(gymId)).revision, memberEmailsEnabled });
  }
  return { gymId, clock, household, member, user, provider, jobs, email, paymentsFor, prepare, delivery, service, links, context, input, campaign, staff, server, drain, token, emailSwitch };
}
const post = (app: ReturnType<Awaited<ReturnType<typeof fixture>>['server']>, path: string, body?: unknown) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
});
const paths = ['createCampaign', 'listCampaigns', 'getCampaign', 'listCampaignRecipients', 'remindCampaign', 'listHouseholdsNeedingCard',
  'listMembersNeedingWaiver'] as const;
async function request(f: Awaited<ReturnType<typeof fixture>>, name: typeof paths[number], id: string, principal: Principal) {
  const contract = linksContracts[name], path = contract.path.replace('{campaignId}', id), app = f.server(principal);
  return contract.method === 'get' ? app.request(path) : post(app, path, name === 'createCampaign' ? f.input() : undefined);
}

describe('campaign contract, authorization and isolation', () => {
  it.each(staffRoles)('declares and enforces every route for %s', async role => {
    const f = await fixture(), c = await f.campaign();
    for (const name of paths) {
      const response = await request(f, name, c.campaign.id, f.staff(role));
      expect(response.status, name).toBe(role === 'coach' ? 403 : 200);
      if (response.ok) {
        expect(linksContracts[name].response.safeParse(await response.json()).success, name).toBe(true);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    }
  });
  it('denies every route to both household logins, signed links, kiosk and anonymous users', async () => {
    const f = await fixture(), c = await f.campaign();
    const other = await factory('households', f.gymId);
    const principals: Principal[] = [
      { kind: 'anonymous' }, { kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() },
      ...[f.household.id, other.id].map(householdId => ({ kind: 'member' as const, userId: f.user.id, scope: { gymId: f.gymId, householdId, role: 'payer' as const } })),
      ...[f.household.id, other.id].map(householdId => ({ kind: 'signed_link' as const, gymId: f.gymId, householdId, linkId: c.link.id, link: { purpose: 'update_card' as const } })),
    ];
    for (const principal of principals) for (const name of paths)
      expect((await request(f, name, c.campaign.id, principal)).status, `${principal.kind}: ${name}`).toBe(principal.kind === 'anonymous' ? 401 : 403);
  });
  it('isolates every route by gym, including lists and creation recipients', async () => {
    const a = await fixture(), b = await fixture(), c = await b.campaign();
    for (const suffix of ['', '/recipients', '/remind']) {
      const path = `/api/link-campaigns/${c.campaign.id}${suffix}`;
      expect((suffix === '/remind' ? await post(a.server(), path) : await a.server().request(path)).status).toBe(404);
    }
    expect((await a.service.list(a.gymId)).data).toEqual([]);
    const list = await a.server().request('/api/link-campaigns');
    expect(linksContracts.listCampaigns.response.parse(await list.json()).data).toEqual([]);
    expect((await post(a.server(), '/api/link-campaigns', { ...a.input(), recipients: [{ householdId: b.household.id }] })).status).toBe(404);
    for (const name of paths) expect((await request(a, name, c.campaign.id, b.staff())).status).toBe(403);
    expect((await a.service.list(a.gymId)).data).toEqual([]);
    await a.service.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence: 'initial' }, a.gymId);
    expect(a.email.messages).toHaveLength(0);
  });
  it('rejects cross-household invoice and member resources atomically', async () => {
    const f = await fixture(), other = await factory('households', f.gymId);
    const foreign = await fixture();
    for (const target of [{ gymId: f.gymId, householdId: other.id }, { gymId: foreign.gymId, householdId: foreign.household.id }]) {
      const invoice = await factory('invoices', target.gymId, { householdId: target.householdId });
      const member = await factory('members', target.gymId, { householdId: target.householdId });
      for (const [purpose, resource] of [['pay_invoice', { invoiceId: invoice.id }], ['sign_waiver', { memberId: member.id }]] as const) {
        const response = await post(f.server(), '/api/link-campaigns', { ...f.input(), purpose, recipients: [{ householdId: f.household.id, ...resource }] });
        expect(response.status).toBe(404);
      }
    }
    expect((await f.service.list(f.gymId)).data).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(signedLinks))).toEqual([]);
  });
  it('rejects invalid schedules, duplicate recipients and expired credentials without partial campaigns', async () => {
    const f = await fixture();
    for (const reminderSchedule of [[3, 3], [7, 3], [0], [-1], [1.5]])
      expect((await post(f.server(), '/api/link-campaigns', { ...f.input(), reminderSchedule })).status).toBe(400);
    expect((await post(f.server(), '/api/link-campaigns', { ...f.input(), recipients: [{ householdId: f.household.id }, { householdId: f.household.id }] })).status).toBe(400);
    expect((await post(f.server(), '/api/link-campaigns', { ...f.input(), expiresAt: f.clock.now().toISOString() })).status).toBe(400);
    expect((await f.service.list(f.gymId)).data).toEqual([]);
  });
  it('paginates and filters campaigns and the disjoint recipient states without secrets', async () => {
    const f = await fixture(), people = await Promise.all(Array.from({ length: 4 }, () => factory('households', f.gymId)));
    const created = await f.service.create(f.context, { ...f.input(), recipients: people.map(p => ({ householdId: p.id })) });
    const recipients = (await f.service.recipients(f.gymId, created.campaign.id)).data;
    await f.links.markUsed({ gymId: f.gymId, linkId: recipients[0]!.link.id });
    await f.links.revoke(f.context, recipients[0]!.link.id);
    await f.links.revoke(f.context, recipients[1]!.link.id);
    await db.forGym(f.gymId, tx => tx.update(signedLinks).set({ expiresAt: f.clock.now() }).where(eq(signedLinks.id, recipients[2]!.link.id)));
    const detail = await f.service.get(f.gymId, created.campaign.id);
    expect(detail.progress).toEqual({ total: 4, pending: 1, completed: 1, revoked: 1, expired: 1 });
    for (const state of ['pending', 'completed', 'revoked', 'expired'] as const)
      expect((await f.service.recipients(f.gymId, created.campaign.id, { state })).data.map(r => r.state)).toEqual([state]);
    expect((await f.service.recipients(f.gymId, created.campaign.id, { limit: 1, offset: 1 })).pagination).toEqual({ total: 4, limit: 1, offset: 1 });
    await f.campaign('onboarding');
    expect((await f.service.list(f.gymId, { purpose: 'update_card' })).data).toHaveLength(1);
    expect((await f.service.list(f.gymId, { limit: 1, offset: 1 })).pagination).toEqual({ total: 2, limit: 1, offset: 1 });
    expect(JSON.stringify([detail, await f.service.recipients(f.gymId, created.campaign.id)])).not.toMatch(/token|stripe_customer|processor/i);
  });
  it('lists only this gym households without a saved card that is not removed, in pages, without Stripe', async () => {
    const f = await fixture(), b = await fixture();
    const [revokedOnly, active, other] = await Promise.all([0, 1, 2].map(() => factory('households', f.gymId)));
    // A household that pays at the gym needs no card, with or without one saved.
    await factory('households', f.gymId, { collection: 'manual' });
    await factory('paymentMethods', f.gymId, { householdId: revokedOnly!.id, processorId: 'pm_revoked', revokedAt: f.clock.now() });
    await factory('paymentMethods', f.gymId, { householdId: active!.id, processorId: 'pm_active', isDefault: true });
    // A card that is saved but not the default still counts as a card, as the editor showed before.
    await factory('paymentMethods', f.gymId, { householdId: other!.id, processorId: 'pm_other' });
    await factory('paymentMethods', b.gymId, { householdId: b.household.id, processorId: 'pm_b', isDefault: true });
    const expected = [f.household.id, revokedOnly!.id].sort();
    const response = await f.server().request('/api/link-campaign-households/needing-card');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(linksContracts.listHouseholdsNeedingCard.response.parse(await response.json())).toEqual({
      data: expected.map(householdId => ({ householdId })), pagination: { limit: 50, nextAfter: null } });
    const first = await f.service.householdsNeedingCard(f.gymId, { limit: 1 });
    expect(first.pagination.nextAfter).toBe(expected[0]);
    // Completing a card between pages must not shift a household past an OFFSET.
    await factory('paymentMethods', f.gymId, { householdId: expected[0]!, processorId: 'pm_between_pages' });
    expect(await f.service.householdsNeedingCard(f.gymId, { limit: 1, after: first.pagination.nextAfter! }))
      .toEqual({ data: [{ householdId: expected[1] }], pagination: { limit: 1, nextAfter: null } });
    // Gym B sees only its own household, which has a card; gym A's households never appear.
    expect(await b.service.householdsNeedingCard(b.gymId)).toEqual({ data: [], pagination: { limit: 50, nextAfter: null } });
    expect(f.paymentsFor).not.toHaveBeenCalled();
  });
  it('lists the members missing a current waiver, by the signed-link rule, in pages and only for this gym', async () => {
    const f = await fixture(), b = await fixture();
    const needing = () => f.service.membersNeedingWaiver(f.gymId).then(page => page.data.map(row => row.memberId).sort());
    // With no current waiver nobody needs one, even with members of every status.
    const person = (status: string, extra: Record<string, unknown> = {}) => factory('members', f.gymId, { householdId: f.household.id, status, ...extra });
    const [one, older, both, retiredOnly, frozen, prospect, cancelled, erased] = [
      await person('active'), await person('trial'), await person('visitor'), await person('active'), await person('frozen'),
      await person('prospect'), await person('cancelled'), await person('active', { anonymizedAt: f.clock.now() })];
    expect(await f.service.membersNeedingWaiver(f.gymId)).toEqual({ data: [], pagination: { limit: 50, nextAfter: null } });
    const first = await factory('waiverTemplates', f.gymId, { name: 'Release' });
    const second = await factory('waiverTemplates', f.gymId, { name: 'Rules' });
    const secondNext = await factory('waiverTemplates', f.gymId, { name: 'Rules', version: 2 });
    await factory('waiverTemplates', f.gymId, { name: 'Old', retiredAt: f.clock.now() });
    const sign = (memberId: string, templateId: string) => factory('waiverSignatures', f.gymId, { memberId, templateId });
    await sign(one!.id, first.id);
    await sign(older!.id, first.id); await sign(older!.id, second.id);
    await sign(both!.id, first.id); await sign(both!.id, secondNext.id);
    await sign(retiredOnly!.id, first.id); await sign(retiredOnly!.id, secondNext.id);
    // Left out: a member who signed both current waivers, one whose only unsigned waiver is retired, the fixture's own
    // member (a prospect), and the prospect, cancelled and erased members.
    expect(await needing()).toEqual([one!.id, older!.id, frozen!.id].sort());
    for (const left of [both!, retiredOnly!, prospect!, cancelled!, erased!, f.member]) expect(await needing()).not.toContain(left.id);
    const response = await f.server().request('/api/link-campaign-members/needing-waiver');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = linksContracts.listMembersNeedingWaiver.response.parse(await response.json());
    expect(body.data.find(row => row.memberId === one!.id)).toEqual({ memberId: one!.id, householdId: f.household.id,
      firstName: one!.firstName, lastName: one!.lastName, householdName: f.household.name, householdEmail: 'payer@example.test' });
    expect(JSON.stringify(body)).not.toMatch(/dateOfBirth|signature|medical|snapshot/i);
    // Signing between pages can't shift a member past an OFFSET.
    await sign(frozen!.id, first.id); await sign(frozen!.id, secondNext.id);
    const pageOne = await f.service.membersNeedingWaiver(f.gymId, { limit: 1 });
    const pageTwo = await f.service.membersNeedingWaiver(f.gymId, { limit: 1, after: pageOne.pagination.nextAfter! });
    expect([...pageOne.data, ...pageTwo.data].map(row => row.memberId)).toEqual([one!.id, older!.id].sort());
    expect(pageOne.pagination.nextAfter).toBe(pageOne.data[0]!.memberId);
    expect(pageTwo.pagination.nextAfter).toBeNull();
    // Gym B has a current waiver and an unsigned active member of its own; neither gym sees the other's members.
    await factory('waiverTemplates', b.gymId, { name: 'Release' });
    const bMember = await factory('members', b.gymId, { householdId: b.household.id, status: 'active' });
    expect((await b.service.membersNeedingWaiver(b.gymId)).data.map(row => row.memberId)).toEqual([bMember.id]);
    expect(await needing()).not.toContain(bMember.id);
    expect((await f.server(f.staff(), b.gymId).request('/api/link-campaign-members/needing-waiver')).status).toBe(403);
    expect(f.paymentsFor).not.toHaveBeenCalled();
  });
  it('creates one waiver link per member and refuses another gym member without storing anything', async () => {
    const f = await fixture(), b = await fixture();
    const [first, second] = [await factory('members', f.gymId, { householdId: f.household.id, status: 'active' }),
      await factory('members', f.gymId, { householdId: f.household.id, status: 'active' })];
    const created = await f.service.create(f.context, { name: 'Waivers', purpose: 'sign_waiver', expiresAt: '2026-11-26T12:00:00Z',
      reminderSchedule: [], recipients: [{ householdId: f.household.id, memberId: first!.id }, { householdId: f.household.id, memberId: second!.id }] });
    const links = (await f.service.recipients(f.gymId, created.campaign.id)).data.map(row => row.link);
    expect(links.map(link => [link.purpose, link.householdId, link.memberId])).toEqual(expect.arrayContaining([
      ['sign_waiver', f.household.id, first!.id], ['sign_waiver', f.household.id, second!.id]]));
    expect(links).toHaveLength(2);
    const foreign = await factory('members', b.gymId, { householdId: b.household.id, status: 'active' });
    const before = await db.forGym(f.gymId, tx => tx.select().from(signedLinks));
    const response = await post(f.server(), '/api/link-campaigns', { name: 'Waivers', purpose: 'sign_waiver', expiresAt: '2026-11-26T12:00:00Z',
      reminderSchedule: [], recipients: [{ householdId: f.household.id, memberId: first!.id }, { householdId: b.household.id, memberId: foreign.id }] });
    expect(response.status).toBe(404);
    expect(await db.forGym(f.gymId, tx => tx.select().from(signedLinks))).toEqual(before);
    expect((await f.service.list(f.gymId)).data).toHaveLength(1);
  });
});

describe('campaign sends and reminders', () => {
  it.each(['USD', 'KWD'])('skips zero %s invoices without emailing or leaving a usable credential', async currency => {
    const f = await fixture(currency);
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents: 0, currency });
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice', recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
    const [before] = await db.forGym(f.gymId, tx => tx.select().from(signedLinks).where(eq(signedLinks.campaignId, c.campaign.id)));
    await f.drain();
    const [after] = await db.forGym(f.gymId, tx => tx.select().from(signedLinks).where(eq(signedLinks.id, before!.id)));
    expect(after).toMatchObject({ tokenHash: before!.tokenHash, revokedAt: f.clock.now() });
    expect(f.email.messages).toEqual([]);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, before!.id)));
    expect(audits.map(row => row.action)).toContain('link_campaign.delivery_skipped');
    expect(audits.map(row => row.action)).not.toContain('link_campaign.delivery_sent');
    f.clock.advance(86400000); expect(await f.service.remindCampaign(f.context, c.campaign.id)).toEqual({ queued: 0 });
  });
  it.each(['paid', 'void'])('completes without email when an invoice is made %s after campaign creation', async status => {
    const f = await fixture();
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents: 30 });
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice', recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status }).where(eq(invoices.id, invoice.id)));
    await f.drain();
    expect(f.email.messages).toEqual([]);
    expect((await f.service.get(f.gymId, c.campaign.id)).progress).toMatchObject({ pending: 0, completed: 1, revoked: 0 });
  });
  it('persists completion when the final two recipients finish concurrently, isolated to their campaign and gym', async () => {
    const f = await fixture(), other = await factory('households', f.gymId);
    const c = await f.service.create(f.context, { ...f.input(), recipients: [{ householdId: f.household.id }, { householdId: other.id }] });
    const recipients = (await f.service.recipients(f.gymId, c.campaign.id)).data;
    const foreign = await fixture(), elsewhere = await foreign.campaign();
    await Promise.all(recipients.map(row => f.links.markUsed({ gymId: f.gymId, linkId: row.link.id })));
    const rows = await db.forGym(f.gymId, tx => tx.select().from(linkCampaigns).where(eq(linkCampaigns.id, c.campaign.id)));
    expect(rows[0]!.completedAt).toEqual(f.clock.now());
    expect((await foreign.service.get(foreign.gymId, elsewhere.campaign.id)).campaign.completedAt).toBeNull();
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, c.campaign.id), eq(auditEvents.action, 'link_campaign.completed'))));
    expect(audits).toHaveLength(1);
  });
  it('persists waiver completion and clears it when a recipient is added', async () => {
    const f = await fixture();
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'sign_waiver',
      recipients: [{ householdId: f.household.id, memberId: f.member.id }] });
    const link = (await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.link;
    const waivers = createWaiversService({ scope: db.forGym, clock: f.clock, uploadsFor: async () => new FakeUploads(f.gymId, f.clock) });
    // No current waiver is outstanding, so first-open completion uses the same path as a persisted final signature.
    expect(await waivers.completeSignedLink(f.gymId, link.id, f.member.id)).toBe(true);
    const saved = async () => (await db.forGym(f.gymId, tx => tx.select().from(linkCampaigns).where(eq(linkCampaigns.id, c.campaign.id))))[0]!.completedAt;
    expect(await saved()).toEqual(f.clock.now());
    const member = await factory('members', f.gymId, { householdId: f.household.id });
    await f.links.create(f.context, { purpose: 'sign_waiver', campaignId: c.campaign.id, householdId: f.household.id,
      memberId: member.id, expiresAt: f.input().expiresAt });
    expect(await saved()).toBeNull();
    expect((await f.service.get(f.gymId, c.campaign.id)).campaign.completedAt).toBeNull();
  });
  it('retries a definitely refused manual notice and closes its undisclosed credential after delivery', async () => {
    const f = await fixture('CAD');
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents: 32, currency: 'CAD' });
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice', recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
    const link = (await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.link;
    f.email.respondNext(new DeliveryError('not_accepted', 'Refused'));
    const payload = { campaignId: c.campaign.id, linkId: link.id, occurrence: 'initial' };
    await expect(f.service.send(payload, f.gymId)).rejects.toThrow('Refused');
    expect((await f.links.get(f.gymId, link.id)).revokedAt).toBeNull();
    await f.service.send(payload, f.gymId);
    expect((await f.links.get(f.gymId, link.id)).revokedAt).toBe(f.clock.now().toISOString());
    expect(f.email.messages).toHaveLength(1);
    expect(f.email.messages[0]!.text).not.toContain('/l/');
  });
  it('keeps a suppressed manual notice pending, so a later reminder still reaches the household', async () => {
    const f = await fixture('CAD');
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents: 32, currency: 'CAD' });
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice', recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
    const link = (await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.link;
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: null }).where(eq(households.id, f.household.id)));
    await f.drain();
    expect(f.email.messages).toEqual([]);
    expect((await f.links.get(f.gymId, link.id)).revokedAt).toBeNull();
    expect((await f.service.get(f.gymId, c.campaign.id)).progress).toMatchObject({ pending: 1, revoked: 0 });
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: 'payer@example.test' }).where(eq(households.id, f.household.id)));
    f.clock.advance(86400000); await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    expect(f.email.messages[0]!.text).not.toContain('/l/');
    expect((await f.links.get(f.gymId, link.id)).revokedAt).toBe(f.clock.now().toISOString());
  });
  it.each(['zero', 'manual'] as const)('preserves a possibly emailed credential when a reminder becomes %s', async mode => {
    const f = await fixture('CAD');
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents: 1000, currency: 'CAD' });
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice', recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
    let token = '';
    vi.spyOn(f.email, 'sendEmail').mockImplementationOnce(async message => {
      token = message.text.match(/\/l\/([A-Za-z0-9_-]+)/)![1]!;
      throw new DeliveryError('unknown', 'Reply lost');
    });
    await f.drain();
    expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents: mode === 'zero' ? 0 : 32 }).where(eq(invoices.id, invoice.id)));
    f.clock.advance(86400000); await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    expect(f.email.messages).toHaveLength(mode === 'zero' ? 0 : 1);
    if (mode === 'manual') {
      expect(f.email.messages[0]!.text).not.toContain('/l/');
      f.clock.advance(86400000); await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
      expect(f.email.messages).toHaveLength(2);
    }
  });
  it('repairs a publication interrupted midway through an audit batch without duplicate sends', async () => {
    const f = await fixture();
    const people = await db.forGym(f.gymId, tx => tx.insert(households).values(Array.from({ length: 12 }, (_, i) => ({
      gymId: f.gymId, name: 'Household ' + i, email: `payer${i}@example.test`,
    }))).returning({ id: households.id }));
    const c = await f.service.create(f.context, { ...f.input(), recipients: people.map(p => ({ householdId: p.id })) });
    const enqueue = f.jobs.enqueue.bind(f.jobs); let sends = 0;
    vi.spyOn(f.jobs, 'enqueue').mockImplementation(async (...args) => {
      if (args[0] === campaignSendJob && ++sends === 7) throw new Error('Publication interrupted');
      return enqueue(...args);
    });
    await expect(f.service.publish({ campaignId: c.campaign.id }, f.gymId)).rejects.toThrow('interrupted');
    await f.service.scan(f.gymId); await f.drain();
    expect(f.jobs.jobs.filter(j => j.name === campaignSendJob)).toHaveLength(12);
    expect(f.email.messages).toHaveLength(12); expect(new Set(f.email.messages.map(m => m.to)).size).toBe(12);
  });
  it('skips a queued occurrence with emails disabled without retries or token changes, then sends the next occurrence', async () => {
    const f = await fixture(), c = await f.campaign(); await f.drain(); const token = f.token();
    f.clock.advance(86400000); await f.service.remindCampaign(f.context, c.campaign.id); await f.emailSwitch(false);
    await f.drain();
    expect(f.jobs.jobs.at(-1)).toMatchObject({ status: 'completed', attempt: 1 });
    expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    const audit = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, c.link.id), eq(auditEvents.action, 'link_campaign.delivery_skipped'))));
    expect(audit).toHaveLength(1); expect(audit[0]!.after).toMatchObject({ campaignId: c.campaign.id, occurrence: 'manual:2026-10-27', reason: 'member_emails_disabled' });
    expect((await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, c.link.id), eq(auditEvents.action, 'link_campaign.delivery_reserved')))))).toHaveLength(1);
    await f.emailSwitch(true); f.clock.set('2026-10-29T16:07:00Z'); await f.service.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(2);
  });
  it('publishes initial sends after restart, uses the signed-link delivery and replays once', async () => {
    const f = await fixture(), c = await f.campaign();
    expect(f.email.messages).toHaveLength(0);
    expect(f.jobs.jobs).toMatchObject([{ name: campaignPublishJob, options: { idempotencyKey: `${c.campaign.id}:initial` } }]);
    const restarted = createCampaignsService({ scope: db.forGym, clock: f.clock, jobs: f.jobs, delivery: f.delivery, paymentsFor: f.paymentsFor });
    await restarted.scan(f.gymId); await restarted.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    expect(f.email.messages[0]!.to).toBe('payer@example.test');
    expect(await f.links.resolve(f.gymId, f.token())).toMatchObject({ status: 'active', principal: { linkId: c.link.id, householdId: f.household.id } });
    const lookup = vi.spyOn(f.provider, 'findCustomerByEmail');
    await restarted.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence: 'initial' }, f.gymId);
    expect(lookup).not.toHaveBeenCalled();
    expect(f.email.messages).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents));
    expect(audits.some(a => a.action === 'link_campaign.created')).toBe(true);
    expect(JSON.stringify(audits)).not.toContain(f.token());
    expect(JSON.stringify(audits)).not.toContain('payer@example.test');
    expect(JSON.stringify(f.jobs.jobs)).not.toContain(f.token());
  });
  it('schedules at gym-local 09:00 through DST, rotates the same link and catches up only the latest day', async () => {
    const f = await fixture(), c = await f.campaign();
    await f.service.scan(f.gymId); await f.drain(); const original = f.token();
    f.clock.set('2026-10-29T15:59:00Z'); await f.service.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    f.clock.set('2026-10-29T16:00:00Z'); await f.service.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(2); expect((await f.links.resolve(f.gymId, original)).status).toBe('not_found');
    expect((await f.links.resolve(f.gymId, f.token())).status).toBe('active');
    f.clock.set('2026-11-02T16:59:00Z'); await f.service.scan(f.gymId); await f.drain(); expect(f.email.messages).toHaveLength(2);
    f.clock.set('2026-11-02T17:00:00Z'); await f.service.scan(f.gymId); await f.drain(); expect(f.email.messages).toHaveLength(3);
    expect((await f.service.get(f.gymId, c.campaign.id)).progress).toMatchObject({ total: 1, pending: 1 });
    expect((await f.links.get(f.gymId, c.link.id)).expiresAt).toBe(c.link.expiresAt);
    const other = await f.campaign(); f.clock.set('2026-11-11T17:00:00Z'); await f.service.scan(f.gymId); await f.drain();
    expect(f.jobs.jobs.filter(j => j.name === campaignSendJob && (j.payload as { campaignId: string }).campaignId === other.campaign.id)
      .map(j => (j.payload as { occurrence: string }).occurrence).sort()).toEqual(['day:7', 'initial']);
    expect(f.email.messages).toHaveLength(4); // The queued but now stale initial job did not send.
  });
  it('an empty schedule sends only the initial message and manual reminders deduplicate per local day', async () => {
    const f = await fixture(), c = await f.service.create(f.context, { ...f.input(), reminderSchedule: [] });
    await f.service.scan(f.gymId); await f.drain();
    f.clock.set('2026-11-02T18:00:00Z'); await f.service.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    await Promise.all([f.service.remindCampaign(f.context, c.campaign.id), f.service.remindCampaign(f.context, c.campaign.id)]); await f.drain();
    expect(f.email.messages).toHaveLength(2);
  });
  it('rejects campaign requests beyond the shared limits', async () => {
    const f = await fixture();
    for (const override of [
      { reminderSchedule: [2147483647] }, { reminderSchedule: Array.from({ length: 11 }, (_, i) => i + 1) },
      { name: 'x'.repeat(121) }, { recipients: Array.from({ length: 2001 }, () => ({ householdId: uuidv7() })) },
      { expiresAt: new Date(f.clock.now().getTime() + 90 * 86400000 + 1).toISOString() },
    ]) await expect(f.service.create(f.context, { ...f.input(), ...override })).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await f.service.list(f.gymId)).data).toEqual([]); expect(f.jobs.jobs).toEqual([]);
    await f.service.create(f.context, { ...f.input(), name: 'x'.repeat(120), reminderSchedule: [1, 2, 3, 4, 5, 6, 7, 8, 9, 365],
      expiresAt: new Date(f.clock.now().getTime() + 90 * 86400000).toISOString() });
  });
  it('does not retry an occurrence reserved before a crash, but permits a later manual reminder', async () => {
    const f = await fixture(), c = await f.campaign();
    await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system',
      action: 'link_campaign.delivery_reserved', targetType: 'signed_link', targetId: c.link.id,
      after: { campaignId: c.campaign.id, occurrence: 'initial' }, occurredAt: f.clock.now() }));
    await f.service.scan(f.gymId); await f.drain(); expect(f.email.messages).toHaveLength(0);
    f.clock.advance(86400000);
    await f.service.remindCampaign(f.context, c.campaign.id); await f.drain(); expect(f.email.messages).toHaveLength(1);
  });
  it.each(['used', 'revoked', 'expired'] as const)('stops a queued reminder when the link becomes %s', async state => {
    const f = await fixture(), c = await f.campaign();
    await f.service.scan(f.gymId);
    if (state === 'used') await f.links.markUsed({ gymId: f.gymId, linkId: c.link.id });
    if (state === 'revoked') await f.links.revoke(f.context, c.link.id);
    if (state === 'expired') f.clock.set(c.link.expiresAt);
    await f.drain(); await f.service.scan(f.gymId);
    expect(f.email.messages).toHaveLength(0);
    expect(await f.service.remindCampaign(f.context, c.campaign.id)).toEqual({ queued: 0 });
  });
  it('rechecks completion after delivery preparation and never reopens a completed link', async () => {
    const f = await fixture(), c = await f.campaign();
    const prepare = f.prepare.getMockImplementation()!;
    f.prepare.mockImplementation(async id => { await f.links.markUsed({ gymId: id, linkId: c.link.id }); return prepare(id); });
    await f.service.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence: 'initial' }, f.gymId);
    expect(f.email.messages).toHaveLength(0);
    expect((await f.service.get(f.gymId, c.campaign.id)).campaign.completedAt).toBe(f.clock.now().toISOString());
  });
  it('respects memberEmailsEnabled for initial sends and reminders, including a switch changed during preparation', async () => {
    const f = await fixture();
    await f.emailSwitch(false);
    const c = await f.campaign();
    await f.service.scan(f.gymId); expect(f.jobs.jobs.filter(j => j.name === campaignSendJob)).toHaveLength(0);
    expect(await f.service.remindCampaign(f.context, c.campaign.id)).toEqual({ queued: 0 });
    await f.service.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence: 'initial' }, f.gymId);
    await f.emailSwitch(true);
    await f.service.scan(f.gymId); await f.drain(); expect(f.email.messages).toHaveLength(1);
    const original = f.token(); f.clock.advance(86400000);
    const prepare = f.prepare.getMockImplementation()!;
    f.prepare.mockImplementation(async id => {
      await f.emailSwitch(false);
      return prepare(id);
    });
    await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    expect((await f.links.resolve(f.gymId, original)).status).toBe('active');
  });
  it('suppresses opted-out recipients and records uncertain SMTP without replaying or adding links', async () => {
    const f = await fixture(), c = await f.campaign();
    await db.forGym(f.gymId, tx => tx.update(members).set({ emailOptOut: true }).where(eq(members.id, f.member.id)));
    await f.service.scan(f.gymId); await f.drain(); expect(f.email.messages).toHaveLength(0);
    await db.forGym(f.gymId, tx => tx.update(members).set({ emailOptOut: false }).where(eq(members.id, f.member.id)));
    f.clock.advance(86400000);
    f.email.respondNext(new Error('SMTP reply lost'));
    await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    await f.service.remindCampaign(f.context, c.campaign.id); await f.drain(); expect(f.email.messages).toHaveLength(0);
    f.clock.advance(86400000); await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    expect((await f.service.get(f.gymId, c.campaign.id)).progress.total).toBe(1);
  });
  it('concurrent delivery callbacks reserve one attempt for the occurrence', async () => {
    const f = await fixture(), c = await f.campaign();
    const payload = { campaignId: c.campaign.id, linkId: c.link.id, occurrence: 'initial' };
    await Promise.all([f.service.send(payload, f.gymId), f.service.send(payload, f.gymId)]);
    expect(f.email.messages).toHaveLength(1);
  });
  it('repairs a crash after campaign commit without creating a second campaign', async () => {
    const f = await fixture();
    vi.spyOn(f.jobs, 'enqueue').mockRejectedValueOnce(new Error('Queue unavailable'));
    const c = await f.campaign(); expect(f.jobs.jobs).toHaveLength(0);
    await f.service.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    expect((await f.service.list(f.gymId)).data.map(d => d.campaign.id)).toEqual([c.campaign.id]);
  });
  it('does not publish or call Stripe when nothing is due, even on the following local day', async () => {
    const f = await fixture(); await f.campaign(); await f.drain();
    const enqueue = vi.spyOn(f.jobs, 'enqueue'), lookup = vi.spyOn(f.provider, 'findCustomerByEmail');
    await f.service.scan(f.gymId); f.clock.advance(86400000); await f.service.scan(f.gymId);
    expect(enqueue).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled();
    expect(f.jobs.jobs).toHaveLength(2); // One publisher and one recipient send.
  });
  it('filters completed and expired campaigns in the scan query without loading their recipients', async () => {
    const f = await fixture(), completed = await f.campaign(), expired = await f.campaign();
    await f.links.markUsed({ gymId: f.gymId, linkId: completed.link.id });
    await db.forGym(f.gymId, tx => tx.update(signedLinks).set({ expiresAt: f.clock.now() }).where(eq(signedLinks.id, expired.link.id)));
    let transactions = 0;
    const service = createCampaignsService({ scope: async (gymId, fn) => { transactions++; return db.forGym(gymId, fn); },
      clock: f.clock, jobs: f.jobs, delivery: f.delivery, paymentsFor: f.paymentsFor });
    const enqueue = vi.spyOn(f.jobs, 'enqueue'); await service.scan(f.gymId);
    expect(transactions).toBe(2); // Gym settings and the grouped active-campaign query only.
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each(['scheduled', 'manual'] as const)('shares one daily send limit when %s wins, including concurrent callbacks', async first => {
    const f = await fixture(), c = await f.campaign(); await f.drain();
    f.clock.set('2026-10-29T16:07:00Z');
    if (first === 'scheduled') { await f.service.scan(f.gymId); await f.drain(); await f.service.remindCampaign(f.context, c.campaign.id); }
    else { await f.service.remindCampaign(f.context, c.campaign.id); await f.drain(); await f.service.scan(f.gymId); }
    await Promise.all(['day:3', 'manual:2026-10-29'].map(occurrence => f.service.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence }, f.gymId)));
    await f.drain(); expect(f.email.messages).toHaveLength(2);
  });
  it.each(['opt_out', 'undeliverable', 'missing_email', 'invalid_email', 'transport_suppressed'] as const)(
    'keeps the earlier token and records suppression for %s', async reason => {
    const f = await fixture(), c = await f.campaign(); await f.drain(); const oldToken = f.token();
    f.clock.advance(86400000);
    if (reason === 'opt_out') await db.forGym(f.gymId, tx => tx.update(members).set({ emailOptOut: true }).where(eq(members.id, f.member.id)));
    if (reason === 'undeliverable') await db.forGym(f.gymId, tx => tx.update(members).set({ emailDeliverable: false }).where(eq(members.id, f.member.id)));
    if (reason === 'missing_email' || reason === 'invalid_email') await db.forGym(f.gymId, tx => tx.update(households)
      .set({ email: reason === 'missing_email' ? null : 'bad\r\naddress' }).where(eq(households.id, f.household.id)));
    if (reason === 'transport_suppressed') f.email.respondNext({ status: 'suppressed', reason: 'disabled' });
    await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    expect((await f.links.resolve(f.gymId, oldToken)).status).toBe('active');
    expect(f.email.messages).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, c.link.id)));
    expect(audits.some(a => a.action === 'link_campaign.delivery_suppressed')).toBe(true);
    expect(audits.some(a => a.action === 'link_campaign.delivery_uncertain')).toBe(false);
  });
  it('keeps a possibly accepted token usable after a lost SMTP reply and never replays it', async () => {
    const f = await fixture(), c = await f.campaign();
    const send = f.email.sendEmail.bind(f.email);
    vi.spyOn(f.email, 'sendEmail').mockImplementationOnce(async message => { await send(message); throw new Error('Reply lost'); });
    await f.drain(); const token = f.token();
    expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    await f.service.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence: 'initial' }, f.gymId);
    expect(f.email.sendEmail).toHaveBeenCalledTimes(1);
  });
  it('treats a transport error without a delivery classification as ambiguous', async () => {
    const f = await fixture(), c = await f.campaign();
    f.email.respondNext(Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' }));
    const send = vi.spyOn(f.email, 'sendEmail'); await f.drain();
    await f.service.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence: 'initial' }, f.gymId);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, c.link.id),
      eq(auditEvents.action, 'link_campaign.delivery_uncertain')))))).toHaveLength(1);
  });
  it.each(['initial', 'reminder'] as const)('releases the %s reservation after a definite non-send and the job retry delivers it', async when => {
    const f = await fixture(), c = await f.campaign();
    let oldToken: string | undefined;
    if (when === 'reminder') { await f.drain(); oldToken = f.token(); f.clock.advance(86400000); }
    f.email.respondNext(new DeliveryError('not_accepted', 'SMTP connection failed'));
    if (when === 'reminder') await f.service.remindCampaign(f.context, c.campaign.id);
    await f.drain();
    // Without an order, the reminder's reservation is not reliably the last row read back.
    const audits = () => db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, c.link.id))
      .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)));
    const reserved = (await audits()).filter(a => a.action === 'link_campaign.delivery_reserved').at(-1)!;
    expect((await audits()).filter(a => a.action === 'link_campaign.delivery_released'))
      .toMatchObject([{ after: { reservation: (reserved.after as { reservation: string }).reservation } }]);
    expect((await audits()).some(a => a.action === 'link_campaign.delivery_not_accepted')).toBe(true);
    // Nothing reached the member, so the earlier email's link still works.
    if (oldToken) expect((await f.links.resolve(f.gymId, oldToken)).status).toBe('active');
    const sentBefore = f.email.messages.length;
    const [retry] = f.jobs.jobs.filter(job => job.name === campaignSendJob && job.status === 'queued');
    expect(retry).toMatchObject({ attempt: 1 });
    // The released reservation no longer counts toward the occurrence or the gym-local day.
    f.clock.set(retry!.runAt); await f.drain();
    expect(f.email.messages).toHaveLength(sentBefore + 1);
    expect((await audits()).filter(a => a.action === 'link_campaign.delivery_sent')).toHaveLength(when === 'reminder' ? 2 : 1);
    expect((await f.links.resolve(f.gymId, f.token())).status).toBe('active');
    if (oldToken) expect((await f.links.resolve(f.gymId, oldToken)).status).not.toBe('active');
    // A delivered occurrence is still never sent again.
    await f.service.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence: (retry!.payload as { occurrence: string }).occurrence }, f.gymId);
    expect(f.email.messages).toHaveLength(sentBefore + 1);
  });
  it('keeps a reservation after an unknown delivery outcome and never retries it', async () => {
    const f = await fixture(), c = await f.campaign();
    f.email.respondNext(new DeliveryError('unknown', 'SMTP delivery outcome is unknown'));
    const send = vi.spyOn(f.email, 'sendEmail'); await f.drain();
    expect(f.jobs.jobs.filter(job => job.name === campaignSendJob)).toMatchObject([{ status: 'completed' }]);
    await f.service.send({ campaignId: c.campaign.id, linkId: c.link.id, occurrence: 'initial' }, f.gymId);
    expect(send).toHaveBeenCalledTimes(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, c.link.id)));
    expect(audits.filter(a => a.action === 'link_campaign.delivery_uncertain')).toHaveLength(1);
    expect(audits.some(a => a.action === 'link_campaign.delivery_released')).toBe(false);
  });
  it('retries an exhausted, unreserved send once on the next gym-local day, without new jobs or touching active ones', async () => {
    const f = await fixture(), c = await f.campaign();
    const prepare = f.prepare.getMockImplementation()!;
    f.prepare.mockImplementation(async gymId => ({ ...await prepare(gymId), origin: 'https://attacker.test/unsafe/path' }));
    const sends = () => f.jobs.jobs.filter(job => job.name === campaignSendJob);
    // Every attempt fails before reservation; the queue's backoff doubles from one second.
    for (let n = 0; n < 9; n++) { await f.drain(); f.clock.advance(2 ** n * 1000); }
    const [failed] = sends();
    expect(sends()).toMatchObject([{ status: 'failed', attempt: 8 }]);
    await f.service.scan(f.gymId);
    expect(sends()).toMatchObject([{ id: failed!.id, status: 'failed' }]);
    f.prepare.mockImplementation(prepare);
    f.clock.set('2026-10-27T12:00:00Z'); // 05:00 the next gym-local day
    await f.service.scan(f.gymId); await f.service.scan(f.gymId);
    // The same job, from 09:00 local like a reminder; the second scan leaves the now active job alone.
    expect(sends()).toMatchObject([{ id: failed!.id, status: 'queued', attempt: 0, runAt: new Date('2026-10-27T16:00:00Z') }]);
    await f.drain(); expect(f.email.messages).toHaveLength(0);
    f.clock.set('2026-10-27T16:00:00Z'); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    expect(sends()).toMatchObject([{ id: failed!.id, status: 'completed' }]);
    expect((await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, c.link.id),
      eq(auditEvents.action, 'link_campaign.delivery_retried')))))).toMatchObject([{ after: { campaignId: c.campaign.id, occurrence: 'initial' } }]);
    f.clock.advance(86_400_000); await f.service.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(1);
  });
  it('leaves a working token untouched when the trusted origin fails before reservation', async () => {
    const f = await fixture(), c = await f.campaign(); await f.drain(); const token = f.token(); f.clock.advance(86400000);
    const prepare = f.prepare.getMockImplementation()!;
    f.prepare.mockImplementation(async gymId => ({ ...await prepare(gymId), origin: 'https://attacker.test/unsafe/path' }));
    await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    expect((await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, c.link.id),
      eq(auditEvents.action, 'link_campaign.delivery_cancelled')))))).toHaveLength(1);
  });
});

describe('campaign customer matching', () => {
  it.each(['paymentsFor', 'findCustomerByEmail'] as const)('sends onboarding once and audits when %s fails', async source => {
    const f = await fixture(), c = await f.campaign('onboarding');
    const lookup = vi.spyOn(f.provider, 'findCustomerByEmail');
    if (source === 'paymentsFor') f.paymentsFor.mockRejectedValue(new AppError('unavailable', 'Stripe is not configured'));
    else lookup.mockRejectedValue(new Error('Lookup failed for payer@example.test / cus_private'));
    await f.drain();
    const send = f.jobs.jobs.find(job => job.name === campaignSendJob)!;
    expect(send).toMatchObject({ status: 'completed', attempt: 1 });
    expect(f.email.messages).toHaveLength(1);
    expect(f.email.messages[0]!.to).toBe(f.household.email);
    expect((await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id))))[0]!.stripeCustomerId).toBeNull();
    await f.service.send(send.payload, f.gymId);
    expect(f.email.messages).toHaveLength(1);
    expect(f.paymentsFor).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(source === 'paymentsFor' ? 0 : 1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'link_campaign.customer_match_failed')));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetType: 'signed_link', targetId: c.link.id,
      after: { campaignId: c.campaign.id, occurrence: 'initial' } });
    expect(audits[0]!.after).toEqual({ campaignId: c.campaign.id, occurrence: 'initial' });
    expect(JSON.stringify(audits)).not.toMatch(/payer@example|cus_private/);
  });
  it('uses only gym-tagged exact email matches naming the household and retains the household revision', async () => {
    const f = await fixture(), c = await f.campaign();
    f.provider.seedCustomer({ id: 'cus_ours', email: 'PAYER@example.test', householdId: f.household.id });
    f.provider.seedCustomer({ id: 'cus_foreign', email: 'payer@example.test', gymId: uuidv7(), householdId: f.household.id });
    const lookup = vi.spyOn(f.provider, 'findCustomerByEmail'), create = vi.spyOn(f.provider, 'createCustomer');
    await f.service.scan(f.gymId); await f.drain();
    const [household] = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id)));
    expect(household).toMatchObject({ stripeCustomerId: 'cus_ours', revision: f.household.revision });
    expect(lookup).toHaveBeenCalledWith('payer@example.test'); expect(create).not.toHaveBeenCalled();
    expect((await f.service.get(f.gymId, c.campaign.id)).progress.completed).toBe(0);
  });
  it.each(['existing', 'ambiguous', 'claimed', 'none', 'reserved'] as const)('leaves %s customer associations alone', async kind => {
    const f = await fixture();
    if (kind !== 'none') f.provider.seedCustomer({ id: 'cus_match', email: 'payer@example.test', householdId: f.household.id });
    if (kind === 'ambiguous') f.provider.seedCustomer({ id: 'cus_two', email: 'payer@example.test', householdId: f.household.id });
    if (kind === 'existing') await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_keep' }).where(eq(households.id, f.household.id)));
    if (kind === 'claimed') await factory('households', f.gymId, { stripeCustomerId: 'cus_match' });
    if (kind === 'reserved') await db.forGym(f.gymId, async tx => {
      const reserved = await writeAudit(tx, { gymId: f.gymId, actorKind: 'system',
        action: 'billing.customer.creation_reserved', targetType: 'household', targetId: f.household.id, occurredAt: f.clock.now() });
      await tx.insert(stripeCustomerCreations).values({ id: uuidv7(), gymId: f.gymId, householdId: f.household.id, reservationId: reserved.id,
        reservedAt: reserved.occurredAt, attemptId: reserved.id, attemptAt: reserved.occurredAt, lastReservedAt: reserved.occurredAt });
    });
    await matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, f.household.id);
    const [row] = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id)));
    expect(row!.stripeCustomerId).toBe(kind === 'existing' ? 'cus_keep' : null);
  });
  it('cannot match another gym household and does not overwrite concurrent customer creation or a changed email', async () => {
    const f = await fixture(), b = await fixture();
    await matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, b.household.id);
    expect(f.paymentsFor).not.toHaveBeenCalled();
    f.provider.seedCustomer({ id: 'cus_match', email: 'payer@example.test' });
    const customers = createCustomersService({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor });
    vi.spyOn(f.provider, 'findCustomerByEmail').mockImplementationOnce(async () => {
      await customers.ensureCustomer(f.gymId, f.household.id);
      return [{ id: 'cus_match', email: 'payer@example.test' }];
    });
    await matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, f.household.id);
    const [row] = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id)));
    expect(row!.stripeCustomerId).not.toBe('cus_match'); expect(row!.stripeCustomerId).not.toBeNull();
    const other = await factory('households', f.gymId, { email: 'payer@example.test' });
    vi.spyOn(f.provider, 'findCustomerByEmail').mockImplementationOnce(async () => {
      await db.forGym(f.gymId, tx => tx.update(households).set({ email: 'changed@example.test' }).where(eq(households.id, other.id)));
      return [{ id: 'cus_other_match', email: 'payer@example.test', householdId: other.id }];
    });
    await matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, other.id);
    expect((await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, other.id))))[0]!.stripeCustomerId).toBeNull();
  });
  it('serializes two households matching the same customer without sharing it', async () => {
    const f = await fixture(), other = await factory('households', f.gymId, { email: 'payer@example.test' });
    f.provider.seedCustomer({ id: 'cus_unique', email: 'payer@example.test', householdId: f.household.id });
    await Promise.all([f.household.id, other.id, f.household.id].map(id => matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, id)));
    const matches = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.stripeCustomerId, 'cus_unique')));
    expect(matches.map(row => row.id)).toEqual([f.household.id]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'link_campaign.customer_matched')))).toHaveLength(1);
    // The link row a test-to-live switch reads, written once with the audit.
    expect(await db.forGym(f.gymId, tx => tx.select().from(householdStripeCustomers))).toMatchObject([{ householdId: f.household.id,
      customerId: 'cus_unique', linkSource: 'matched', linkedAt: f.clock.now(), adoptedAt: null }]);
  });
  it('never links a customer whose metadata names another household, and prefers one naming this household', async () => {
    const f = await fixture(), other = await factory('households', f.gymId, { email: 'payer@example.test' });
    const match = () => matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, f.household.id);
    const linked = async () => (await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id))))[0]!.stripeCustomerId;
    // The only customer with this email is household B's own, so household A stays unlinked.
    f.provider.seedCustomer({ id: 'cus_other_household', email: 'payer@example.test', householdId: other.id });
    await match(); expect(await linked()).toBeNull();
    // A customer naming no household is never linked by email, so A stays unlinked with it too.
    f.provider.seedCustomer({ id: 'cus_untagged', email: 'payer@example.test' });
    await match(); expect(await linked()).toBeNull();
    f.provider.seedCustomer({ id: 'cus_own', email: 'payer@example.test', householdId: f.household.id });
    await match(); expect(await linked()).toBe('cus_own');
    const audit = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'link_campaign.customer_matched')));
    expect(audit.map(a => a.after)).toEqual([{ matched: true, customerId: 'cus_own', tagged: true }]);
    // Household B's turn: its own customer, never A's.
    await matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, other.id);
    expect((await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, other.id))))[0]!.stripeCustomerId).toBe('cus_other_household');
  });
  it('links no untagged match, even when the other household customers are excluded', async () => {
    const f = await fixture(), other = await factory('households', f.gymId, { email: 'payer@example.test' });
    f.provider.seedCustomer({ id: 'cus_other_household', email: 'payer@example.test', householdId: other.id });
    f.provider.seedCustomer({ id: 'cus_untagged', email: 'payer@example.test' });
    await matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, f.household.id);
    expect((await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id))))[0]!.stripeCustomerId).toBeNull();
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'link_campaign.customer_matched')))).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(householdStripeCustomers))).toEqual([]);
  });
});

describe('campaign matching after a customer creation reservation', () => {
  const minutes = (n: number) => n * 60 * 1000;
  async function reserved(outcome: 'lost' | 'failed') {
    const f = await fixture(), customers = createCustomersService({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor });
    // A lost reply leaves a customer at the provider naming this household; a failed call leaves none.
    if (outcome === 'lost') f.provider.loseNextResponse('createCustomer');
    else vi.spyOn(f.provider, 'createCustomer').mockRejectedValueOnce(new Error('Stripe unavailable'));
    await expect(customers.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow();
    const match = () => matchCampaignCustomer({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor }, f.gymId, f.household.id);
    const read = () => db.forGym(f.gymId, async tx => ({
      customer: (await tx.select().from(households).where(eq(households.id, f.household.id)))[0]!.stripeCustomerId,
      audits: (await tx.select().from(auditEvents).where(eq(auditEvents.targetId, f.household.id))).map(a => a.action).sort(),
    }));
    return { ...f, customers, match, read };
  }
  it('leaves an active reservation alone, without a provider lookup, for its whole 15-minute lease', async () => {
    const f = await reserved('failed');
    f.provider.seedCustomer({ id: 'cus_dashboard', email: 'payer@example.test' });
    const lookup = vi.spyOn(f.provider, 'findCustomerByEmail');
    f.clock.advance(minutes(15) - 1); await f.match();
    expect(lookup).not.toHaveBeenCalled();
    expect((await f.read()).customer).toBeNull();
  });
  it('adopts the customer a lost creation reply made once the lease ends, without releasing the reservation', async () => {
    const f = await reserved('lost');
    f.provider.seedCustomer({ id: 'cus_dashboard', email: 'payer@example.test' });
    const [created] = (await f.provider.findCustomerByEmail('payer@example.test')).filter(c => c.householdId === f.household.id);
    f.clock.advance(minutes(15)); await f.match();
    expect(await f.read()).toEqual({ customer: created!.id,
      audits: ['billing.customer.creation_reserved', 'link_campaign.customer_matched'] });
    // The creation now finds the household linked and makes no second customer.
    const create = vi.spyOn(f.provider, 'createCustomer');
    expect(await f.customers.ensureCustomer(f.gymId, f.household.id)).toBe(created!.id);
    expect(create).not.toHaveBeenCalled();
  });
  it.each(['lost', 'failed'] as const)('audits one hold after a %s reply and an email change and shows it only to the owning gym', async outcome => {
    const f = await reserved(outcome), c = await f.campaign();
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: 'changed@example.test' }).where(eq(households.id, f.household.id)));
    f.provider.seedCustomer({ id: 'cus_new_address', email: 'changed@example.test' });
    f.clock.advance(minutes(16));
    const lookup = vi.spyOn(f.provider, 'findCustomerByEmail');
    await f.match();
    await f.match();
    expect(lookup).toHaveBeenCalledTimes(2);
    const holds = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'link_campaign.customer_match_held')));
    expect(holds).toHaveLength(1);
    expect(Object.keys(holds[0]!.after!)).toEqual(['reservation']);
    expect((await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.customerMatchHeld).toBe(true);
    const other = await fixture();
    expect(await db.forGym(other.gymId, tx => campaignCustomerHolds(tx, [f.household.id], f.clock.now()))).toEqual(new Set());
    await expect(f.service.recipients(other.gymId, c.campaign.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.customers.ensureCustomer(f.gymId, f.household.id)).rejects.toMatchObject({ reason: 'details_changed' });
    expect(await f.provider.findCustomerByEmail('payer@example.test')).toHaveLength(outcome === 'lost' ? 1 : 0);
  });
  it('shows a hold only on pending recipients of purposes that match customers', async () => {
    const f = await reserved('failed'), c = await f.campaign();
    const member = await factory('members', f.gymId, { householdId: f.household.id });
    const waiver = await f.service.create(f.context, { ...f.input(), purpose: 'sign_waiver',
      recipients: [{ householdId: f.household.id, memberId: member.id }] });
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: 'changed@example.test' }).where(eq(households.id, f.household.id)));
    f.clock.advance(minutes(16));
    const held = async (id: string) => (await f.service.recipients(f.gymId, id)).data[0]!.customerMatchHeld;
    expect(await held(c.campaign.id)).toBe(true);
    expect(await held(waiver.campaign.id)).toBe(false);
    await db.forGym(f.gymId, tx => tx.update(signedLinks).set({ usedAt: f.clock.now() }).where(eq(signedLinks.campaignId, c.campaign.id)));
    expect(await held(c.campaign.id)).toBe(false);
  });
  it('links a customer explicitly naming the household at its new email despite an expired creation hold', async () => {
    const f = await reserved('failed');
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: 'changed@example.test' }).where(eq(households.id, f.household.id)));
    f.provider.seedCustomer({ id: 'cus_email_only', email: 'changed@example.test' });
    f.provider.seedCustomer({ id: 'cus_household_proven', email: 'changed@example.test', householdId: f.household.id });
    f.clock.advance(minutes(16)); await f.match();
    expect((await f.read()).customer).toBe('cus_household_proven');
    expect((await f.read()).audits).not.toContain('billing.customer.creation_released');
  });
  it('rechecks the reservation hash under the lock when the household name changes during lookup', async () => {
    const f = await reserved('failed');
    f.clock.advance(minutes(16));
    vi.spyOn(f.provider, 'findCustomerByEmail').mockImplementationOnce(async () => {
      await db.forGym(f.gymId, tx => tx.update(households).set({ name: 'Changed payer' }).where(eq(households.id, f.household.id)));
      return [{ id: 'cus_candidate', email: f.household.email! }];
    });
    await f.match();
    expect(await f.read()).toEqual({ customer: null, audits: ['billing.customer.creation_reserved', 'link_campaign.customer_match_held'] });
  });
  it('audits a released reservation once even when the email is removed, and clears the staff notice after linking', async () => {
    const f = await reserved('failed'), c = await f.campaign();
    f.clock.advance(minutes(16)); await f.match();
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: null }).where(eq(households.id, f.household.id)));
    await Promise.all([f.match(), f.match()]); await f.match();
    expect((await f.read()).audits).toEqual(['billing.customer.creation_released', 'billing.customer.creation_reserved', 'link_campaign.customer_match_held']);
    expect((await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.customerMatchHeld).toBe(true);
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_reconciled' }).where(eq(households.id, f.household.id)));
    expect((await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.customerMatchHeld).toBe(false);
  });
  it('shows the hold two customers naming the household make on card recipients only, and only to the owning gym', async () => {
    const f = await reserved('failed'), c = await f.campaign();
    const member = await factory('members', f.gymId, { householdId: f.household.id });
    const waiver = await f.service.create(f.context, { ...f.input(), purpose: 'sign_waiver',
      recipients: [{ householdId: f.household.id, memberId: member.id }] });
    f.provider.seedCustomer({ id: 'cus_named_one', email: 'payer@example.test', householdId: f.household.id });
    f.provider.seedCustomer({ id: 'cus_named_two', email: 'payer@example.test', householdId: f.household.id });
    f.clock.advance(minutes(16)); await f.match();
    expect((await f.read()).audits).toEqual(['billing.customer.creation_reserved', 'link_campaign.customer_match_ambiguous']);
    const held = async (id: string) => (await f.service.recipients(f.gymId, id)).data[0]!.customerMatchHeld;
    expect(await held(c.campaign.id)).toBe(true);
    expect(await held(waiver.campaign.id)).toBe(false);
    const other = await fixture();
    expect(await db.forGym(other.gymId, tx => campaignCustomerHolds(tx, [f.household.id], f.clock.now()))).toEqual(new Set());
  });
  it('releases a failed creation reservation once the lease ends and links no email-only match', async () => {
    const f = await reserved('failed');
    f.provider.seedCustomer({ id: 'cus_dashboard', email: 'payer@example.test' });
    f.clock.advance(minutes(15)); await f.match(); await f.match();
    expect(await f.read()).toEqual({ customer: null,
      audits: ['billing.customer.creation_released', 'billing.customer.creation_reserved'] });
  });
  it('releases once with no match, and a retried creation renews the lease', async () => {
    const f = await reserved('failed');
    f.clock.advance(minutes(20)); await f.match(); await f.match();
    expect((await f.read()).audits).toEqual(['billing.customer.creation_released', 'billing.customer.creation_reserved']);
    // The creation replays its reservation (and fails again): matching waits another lease from that retry.
    vi.spyOn(f.provider, 'createCustomer').mockRejectedValueOnce(new Error('Stripe unavailable'));
    await expect(f.customers.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow();
    f.provider.seedCustomer({ id: 'cus_own', email: 'payer@example.test', householdId: f.household.id });
    f.clock.advance(minutes(14)); await f.match();
    expect((await f.read()).customer).toBeNull();
    f.clock.advance(minutes(1)); await f.match();
    expect(await f.read()).toEqual({ customer: 'cus_own', audits: ['billing.customer.creation_released',
      'billing.customer.creation_reserved', 'billing.customer.creation_retried', 'link_campaign.customer_matched'] });
  });
  it('does not act when a creation retries between the lookup and the link', async () => {
    const f = await reserved('failed');
    f.provider.seedCustomer({ id: 'cus_own', email: 'payer@example.test', householdId: f.household.id });
    f.clock.advance(minutes(16));
    const original = f.provider.findCustomerByEmail.bind(f.provider);
    vi.spyOn(f.provider, 'findCustomerByEmail').mockImplementationOnce(async email => {
      const create = vi.spyOn(f.provider, 'createCustomer').mockRejectedValueOnce(new Error('Stripe unavailable'));
      await expect(f.customers.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow();
      create.mockRestore();
      return original(email);
    });
    await f.match();
    expect(await f.read()).toEqual({ customer: null, audits: ['billing.customer.creation_reserved', 'billing.customer.creation_retried'] });
  });
});

describe('campaign completion and production registrations', () => {
  it('shows a replaced page for a rotated campaign token and explains replacement in both email formats', async () => {
    const f = await fixture(), c = await f.campaign(); await f.drain(); const original = f.token();
    f.clock.advance(86400000); await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    const checkout = createSignedLinkCheckout({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor, originFor: async () => origin });
    configureLinkPages({ brandingFor: gymId => createSettingsService({ scope: db.forGym }).get(gymId), scope: db.forHousehold, links: f.links, checkout, receiptKey: new Uint8Array(32).fill(7),
      waivers: createWaiversService({ scope: db.forGym, clock: f.clock, uploadsFor: async () => new FakeUploads(f.gymId, f.clock) }) });
    const app = (gymId = f.gymId) => createApp({ clock: f.clock, skipSetup: true, authorize, origin, contributions: areaContributions,
      resolveGym: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), gym: { gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
      session: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), principal: { kind: 'anonymous' } }); await next(); }, rateLimit: { limit: 10000 } });
    const response = await app().request(origin + '/l/' + original), body = await response.text();
    expect(response.status).toBe(404); expect(body).toContain('This link was replaced'); expect(body).toContain('newest email');
    expect(body).not.toContain('/l/client.js'); expect(body).not.toContain(f.household.email);
    expect(response.headers.get('cache-control')).toBe('no-store, private');
    expect((await app().request(origin + '/l/' + f.token())).status).toBe(200);
    expect((await app().request(origin + '/api/links/update-card', { headers: { authorization: 'Bearer ' + original } })).status).toBe(404);
    const otherGym = uuidv7(); await factory('gyms', otherGym);
    expect(await (await app(otherGym).request(origin + '/l/' + original)).text()).toBe(body);
    expect(await (await app().request(origin + '/l/campaign_' + 'a'.repeat(43))).text()).toBe(body);
    expect(f.email.messages).toHaveLength(2);
    for (const message of f.email.messages) for (const format of [message.text, message.html]) {
      const notice = 'This email replaces any earlier email for the same request';
      expect(format).toContain(notice);
      expect(format).toContain(messages['footer']);
      expect(format.indexOf(notice)).toBeLessThan(format.indexOf(messages['footer']!));
    }
  });
  it.each(['paid', 'void'] as const)('completes a pending pay-link request for an invoice closed elsewhere (%s)', async status => {
    for (const disclosed of [true, false]) {
      const f = await fixture();
      const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents: 1000 });
      const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice',
        recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
      if (disclosed) await f.drain();
      const link = (await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.link;
      if (status === 'paid') await createInvoiceTransitions({ scope: db.forGym, clock: f.clock }).manualPayment(f.context, {
        invoiceId: invoice.id, paymentId: uuidv7(), amountCents: invoice.amountCents, currency: invoice.currency,
        method: 'cash', reference: 'paid at desk', paidAt: f.clock.now().toISOString() });
      else await db.forGym(f.gymId, tx => tx.update(invoices).set({ status }).where(eq(invoices.id, invoice.id)));
      const matching = vi.spyOn(f.provider, 'findCustomerByEmail');
      matching.mockClear(); f.paymentsFor.mockClear(); f.prepare.mockClear();
      const before = f.email.messages.length;
      f.clock.advance(86400000);
      if (disclosed) await f.service.remindCampaign(f.context, c.campaign.id);
      await f.drain();
      expect(matching).not.toHaveBeenCalled(); expect(f.paymentsFor).not.toHaveBeenCalled(); expect(f.prepare).not.toHaveBeenCalled();
      expect(f.email.messages).toHaveLength(before);
      expect((await f.service.get(f.gymId, c.campaign.id))).toMatchObject({
        campaign: { completedAt: f.clock.now().toISOString() }, progress: { total: 1, completed: 1, pending: 0, revoked: 0 } });
      const records = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, link.id)));
      expect(records.filter(record => record.action === 'link_campaign.delivery_reserved')).toHaveLength(disclosed ? 1 : 0);
      expect(records.some(record => record.action === 'signed_link.used' && (record.after as { reason?: string })?.reason === 'invoice_closed')).toBe(true);
      expect(await f.service.remindCampaign(f.context, c.campaign.id)).toEqual({ queued: 0 });
      await f.service.scan(f.gymId); await f.drain();
      expect(f.email.messages).toHaveLength(before);
    }
  });
  it('completes a pay-link invoice closed during delivery preparation without reserving a send', async () => {
    const f = await fixture();
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents: 1000 });
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice',
      recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
    const prepare = f.prepare.getMockImplementation()!;
    f.prepare.mockImplementationOnce(async id => {
      const delivery = await prepare(id);
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'paid', paidAt: f.clock.now() }).where(eq(invoices.id, invoice.id)));
      return delivery;
    });
    await f.drain();
    expect(f.email.messages).toHaveLength(0);
    expect((await f.service.get(f.gymId, c.campaign.id)).progress).toMatchObject({ completed: 1, pending: 0, revoked: 0 });
    const [link] = (await f.service.recipients(f.gymId, c.campaign.id)).data;
    const records = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, link!.link.id)));
    expect(records.some(record => record.action === 'link_campaign.delivery_reserved')).toBe(false);
  });
  it.each([[32, 'CAD'], [1255, 'KWD']] as const)('omits link replacement guidance from a manual-payment campaign for %s %s', async (amountCents, currency) => {
    const f = await fixture(currency);
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents, currency });
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice',
      recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
    await f.drain();
    f.clock.advance(86400000); await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    expect((await f.service.get(f.gymId, c.campaign.id)).progress).toMatchObject({ pending: 0, revoked: 1 });
    const link = (await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.link;
    const records = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, link.id)));
    expect(records.map(row => row.action)).toContain('link_campaign.delivery_manual');
    expect(records.map(row => row.action)).not.toContain('link_campaign.delivery_sent');
    for (const message of f.email.messages) for (const format of [message.text, message.html]) {
      expect(format).toContain('Contact the gym to arrange a manual payment');
      expect(format).not.toContain('/l/');
      expect(format).not.toContain(campaignMessages.replacementNotice);
      expect(format).not.toContain('links/campaigns:replacementNotice');
    }
  });
  it.each([true, false])('uses the delivery-selected mode when an invoice changes during preparation (manual: %s)', async manual => {
    const f = await fixture();
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1, amountCents: 1000 });
    const c = await f.service.create(f.context, { ...f.input(), purpose: 'pay_invoice',
      recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] });
    await f.drain();
    const original = f.token();
    const amount = (amountCents: number) => db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents }).where(eq(invoices.id, invoice.id)));
    await amount(manual ? 1000 : 20);
    const prepare = f.prepare.getMockImplementation()!;
    f.prepare.mockImplementationOnce(async id => { const delivery = await prepare(id); await amount(manual ? 20 : 1000); return delivery; });
    f.clock.advance(86400000); await f.service.remindCampaign(f.context, c.campaign.id); await f.drain();
    expect(f.email.messages).toHaveLength(2);
    if (manual) {
      expect(f.email.messages[1]!.text).not.toContain('/l/');
      await amount(1000);
      expect((await f.links.resolve(f.gymId, original)).status).toBe('active');
    } else {
      expect(f.token()).not.toBe(original);
      expect((await f.links.resolve(f.gymId, f.token())).status).toBe('active');
      expect((await f.links.resolve(f.gymId, original)).status).not.toBe('active');
    }
  });
  it.each(['update_card', 'pay_invoice'] as const)('protects the old %s token through Checkout and completes its real browser return', async purpose => {
    const f = await fixture();
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'open', number: 1 });
    const c = await f.service.create(f.context, purpose === 'pay_invoice'
      ? { ...f.input(), purpose, recipients: [{ householdId: f.household.id, invoiceId: invoice.id }] } : f.input());
    const link = (await f.service.recipients(f.gymId, c.campaign.id)).data[0]!.link;
    await f.drain(); const token = f.token();
    const checkout = createSignedLinkCheckout({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor, originFor: async () => origin });
    configureLinkPages({ brandingFor: gymId => createSettingsService({ scope: db.forGym }).get(gymId), scope: db.forHousehold, links: f.links, checkout, receiptKey: new Uint8Array(32).fill(7),
      waivers: createWaiversService({ scope: db.forGym, clock: f.clock, uploadsFor: async () => new FakeUploads(f.gymId, f.clock) }) });
    const app = createApp({ clock: f.clock, skipSetup: true, authorize, origin, contributions: areaContributions,
      resolveGym: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
      session: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), principal: { kind: 'anonymous' } }); await next(); }, rateLimit: { limit: 10000 } });
    f.clock.set('2026-10-29T15:59:00Z');
    const path = '/api/links/' + purpose.replaceAll('_', '-');
    const started = await app.request(origin + path + '/checkout', { method: 'POST', headers: { origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
    expect(started.status).toBe(200); const cookie = started.headers.get('set-cookie')!.split(';')[0]!;
    const session = await checkout.start(f.gymId, link.id);
    f.clock.set('2026-10-29T16:07:00Z'); await f.service.scan(f.gymId);
    expect(await f.service.remindCampaign(f.context, c.campaign.id)).toEqual({ queued: 0 });
    await f.drain(); expect(f.email.messages).toHaveLength(1); expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    expect((await app.request(origin + '/l/return', { headers: { cookie } })).headers.get('location')).toBe('/l/' + token + '?returned=1');
    const complete = () => app.request(origin + path + '/complete', { method: 'POST', headers: { origin, cookie, authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
    expect(await (await complete()).json()).toEqual({ data: { completed: false } });
    const paid = f.provider.completeCheckout(session.session.id), handlers = new Map<string, WebhookHandler>();
    registerBillingWebhookHandlers({ register(type, handler) { handlers.set(type, handler); } }, { scope: db.forGym, clock: f.clock,
      transitions: createInvoiceTransitions({ scope: db.forGym, clock: f.clock }) });
    await handlers.get('checkout.session.completed')!({ id: 'evt_' + uuidv7(), type: 'checkout.session.completed', gymId: f.gymId, objectId: paid.id, objectKind: 'checkout' },
      { gymId: f.gymId, clock: f.clock, timezone: 'UTC', attempt: 1, jobId: uuidv7(), payments: f.provider });
    expect(await (await complete()).json()).toEqual({ data: { completed: true } });
    expect((await f.service.get(f.gymId, c.campaign.id)).progress.completed).toBe(1);
    expect((await f.links.resolve(f.gymId, token)).status).toBe('used');
  });
  it('queues a still-current reminder after the 24-hour Checkout hold, but not one millisecond earlier', async () => {
    const f = await fixture(), c = await f.campaign(); await f.drain(); const token = f.token();
    f.clock.set('2026-10-29T15:59:00Z');
    await createSignedLinkCheckout({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor, originFor: async () => origin }).start(f.gymId, c.link.id);
    f.clock.advance(86400000 - 1); await f.service.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(1); expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    f.clock.advance(1); await f.service.scan(f.gymId); await f.drain();
    expect(f.email.messages).toHaveLength(2);
  });
  it('does not let another gym Checkout audit block this gym, even with the same target ID', async () => {
    const a = await fixture(), b = await fixture(), c = await a.campaign();
    await db.forGym(b.gymId, tx => writeAudit(tx, { gymId: b.gymId, actorKind: 'system', action: 'billing.card_setup.started',
      targetType: 'signed_link', targetId: c.link.id, occurredAt: a.clock.now() }));
    await a.drain(); expect(a.email.messages).toHaveLength(1);
  });
  it.each(['before_send', 'during_prepare'] as const)('drops an already-published reminder when Checkout starts %s, without rotating its token', async when => {
    const f = await fixture(), c = await f.campaign(); await f.drain(); const token = f.token(); f.clock.advance(86400000);
    await f.service.remindCampaign(f.context, c.campaign.id);
    const checkout = createSignedLinkCheckout({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor, originFor: async () => origin });
    if (when === 'before_send') await checkout.start(f.gymId, c.link.id);
    else { const prepare = f.prepare.getMockImplementation()!; f.prepare.mockImplementationOnce(async gymId => { await checkout.start(gymId, c.link.id); return prepare(gymId); }); }
    await f.drain(); expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    expect(f.email.messages).toHaveLength(1);
    const audit = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, c.link.id), eq(auditEvents.action, 'link_campaign.delivery_deferred'))));
    expect(audit).toHaveLength(1);
    f.clock.advance(86400000); await f.drain(); expect(f.email.messages).toHaveLength(1);
    await f.service.remindCampaign(f.context, c.campaign.id); await f.drain(); expect(f.email.messages).toHaveLength(2);
  });
  it.each(['onboarding', 'update_card'] as const)('tracks %s after missed webhook recovery and a late card-saved event', async purpose => {
    const f = await fixture(), c = await f.campaign(purpose);
    await f.service.scan(f.gymId); await f.drain();
    const token = f.token();
    const checkout = createSignedLinkCheckout({ scope: db.forGym, clock: f.clock, paymentsFor: f.paymentsFor, originFor: async () => origin });
    const opened = await checkout.start(f.gymId, c.link.id);
    expect(await checkout.complete(f.gymId, c.link.id, opened.session.id)).toBe(false);
    expect((await f.service.get(f.gymId, c.campaign.id)).progress.pending).toBe(1);
    const session = f.provider.completeCheckout(opened.session.id);
    expect(await checkout.complete(f.gymId, c.link.id, session.id)).toBe(true);
    expect((await f.service.get(f.gymId, c.campaign.id)).progress.completed).toBe(1);
    const handlers = new Map<string, WebhookHandler>();
    registerBillingWebhookHandlers({ register(type, handler) { handlers.set(type, handler); } }, { scope: db.forGym, clock: f.clock,
      transitions: createInvoiceTransitions({ scope: db.forGym, clock: f.clock }) });
    // Exercise both existing ways the card can arrive.
    const event = purpose === 'onboarding'
      ? { id: 'evt_' + uuidv7(), type: 'setup_intent.succeeded', gymId: f.gymId, objectKind: 'setup' as const, objectId: session.setupId! }
      : { id: 'evt_' + uuidv7(), type: 'checkout.session.completed', gymId: f.gymId, objectKind: 'checkout' as const, objectId: session.id };
    await handlers.get(event.type)!(event, { gymId: f.gymId, clock: f.clock, timezone: 'America/Vancouver', jobId: uuidv7(), attempt: 1, payments: f.provider });
    expect(await checkout.complete(f.gymId, c.link.id, session.id)).toBe(true);
    const detail = await f.service.get(f.gymId, c.campaign.id);
    expect(detail.progress).toMatchObject({ completed: 1, pending: 0 });
    expect(detail.campaign.completedAt).toBe(f.clock.now().toISOString());
    expect((await db.forGym(f.gymId, tx => tx.select().from(linkCampaigns).where(eq(linkCampaigns.id, c.campaign.id))))[0]!.completedAt).toEqual(f.clock.now());
    expect((await f.links.resolve(f.gymId, token)).status).toBe('used');
    f.clock.advance(7 * 86400000); await f.service.scan(f.gymId); await f.drain();
    expect(await f.service.remindCampaign(f.context, c.campaign.id)).toEqual({ queued: 0 });
    expect(f.email.messages).toHaveLength(1);
  });
  it('creates, delivers and reads progress through createApp with the real area registrations', async () => {
    const f = await fixture(); configureCampaigns(f.service);
    const app = createApp({ clock: f.clock, skipSetup: true, authorize, origin, contributions: areaContributions, rateLimit: { limit: 10000 },
      resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'America/Vancouver', enabledModules: new Set() } }); await next(); },
      session: async (c, next) => { c.set('context', { ...c.get('context'), principal: f.staff() }); await next(); },
    });
    const response = await app.request(origin + '/api/link-campaigns', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(f.input()) });
    expect(response.status).toBe(200);
    const created = linksContracts.createCampaign.response.parse(await response.json()).data;
    const publication = f.jobs.jobs.find(j => j.name === campaignPublishJob)!;
    await areaContributions.jobs.find(j => j.id === campaignPublishJob)!.handler(publication.payload,
      { gymId: f.gymId, timezone: 'America/Vancouver', clock: f.clock, jobId: uuidv7(), attempt: 1 });
    const scan = areaContributions.jobs.find(j => j.id === 'links.campaigns.scan')!;
    await scan.handler({}, { gymId: f.gymId, timezone: 'America/Vancouver', clock: f.clock, jobId: uuidv7(), attempt: 1 });
    const job = f.jobs.jobs.find(j => j.name === campaignSendJob)!;
    await areaContributions.jobs.find(j => j.id === campaignSendJob)!.handler(job.payload, { gymId: f.gymId, timezone: 'America/Vancouver', clock: f.clock, jobId: uuidv7(), attempt: 1 });
    expect((await f.links.resolve(f.gymId, f.token())).status).toBe('active');
    const result = await app.request(origin + '/api/link-campaigns/' + created.campaign.id);
    expect(result.status).toBe(200);
    expect(linksContracts.getCampaign.response.parse(await result.json()).data.progress).toMatchObject({ total: 1, pending: 1 });
    const [stored] = await db.forGym(f.gymId, tx => tx.select().from(linkCampaigns).where(and(eq(linkCampaigns.id, created.campaign.id), eq(linkCampaigns.gymId, f.gymId))));
    expect(stored!.createdBy).toBe(f.user.id);
  });
});
