// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, asc, eq } from 'drizzle-orm';
import { auditEvents, invoices, signedLinks, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, createTranslator, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import {
  createSignedLinkResponseSchema, signedLinkListResponseSchema, signedLinkResponseSchema,
  type CreateSignedLinkRequest, type SignedLinkPurposeName,
} from '@plaingym/shared/contracts';
import { isInTransaction, runInTransaction } from '@plaingym/shared/transaction';
import { TestClock } from '../../core/clock.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { DeliveryError, FakeEmail } from '../../infra/email/index.js';
import { createSignedLinksService, type SignedLinkPrincipal } from './service.js';
import { createSignedLinksRoutes } from './service.routes.js';
import type { PreparedSignedLinkDelivery } from './service.delivery.js';

const database = useTestDatabase(), factory = createFactories(database);
type HouseholdReads = Parameters<Parameters<typeof database.forHousehold>[1]>[0];
const firstPage = { limit: 100, offset: 0 };
const clock = new TestClock('2026-10-22T12:00:00Z');
const service = createSignedLinksService({ scope: database.forGym, clock });
const gymA = uuidv7(), gymB = uuidv7();
const mutation = { gymId: gymA, actor: { kind: 'system' } } as const;
const email = new FakeEmail();
let householdA: string, householdOther: string, householdB: string;
let memberA: string, siblingA: string, memberOther: string, memberB: string;
let invoiceA: string, invoiceSibling: string, invoiceOther: string, invoiceB: string;
let userId: string;
let delivery: PreparedSignedLinkDelivery;
/** Makes every `select(...).from(invoices).where(...)` in this transaction match no row, as if the invoice were gone. */
const hideInvoices = (tx: Parameters<Parameters<typeof database.forGym>[1]>[0]) => new Proxy(tx, {
  get(target, prop, receiver) {
    if (prop !== 'select') return Reflect.get(target, prop, receiver);
    return (fields?: Parameters<typeof target.select>[0]) => {
      const builder = fields ? target.select(fields) : target.select();
      return new Proxy(builder, {
        get(bTarget, bProp, bReceiver) {
          if (bProp !== 'from') return Reflect.get(bTarget, bProp, bReceiver);
          return (table: Parameters<typeof builder.from>[0]) => {
            const query = bTarget.from(table);
            if (table !== invoices) return query;
            return new Proxy(query, {
              get(qTarget, qProp, qReceiver) {
                if (qProp !== 'where') return Reflect.get(qTarget, qProp, qReceiver);
                return () => qTarget.where(eq(invoices.id, uuidv7()));
              },
            });
          };
        },
      });
    };
  },
});
const request = (purpose: SignedLinkPurposeName = 'update_card'): CreateSignedLinkRequest => {
  const fields = { householdId: householdA, expiresAt: '2026-10-23T12:00:00Z' };
  return purpose === 'pay_invoice' ? { ...fields, purpose, invoiceId: invoiceA }
    : purpose === 'sign_waiver' ? { ...fields, purpose, memberId: memberA } : { ...fields, purpose };
};
const sendRequest = (purpose?: SignedLinkPurposeName) => ({ ...request(purpose), sendGeneration: uuidv7() });
const sending = createSignedLinksService({ scope: database.forGym, clock, delivery: {
  async prepare(gymId) { expect(isInTransaction()).toBe(false); return { ...delivery, gymId }; },
} });
beforeAll(async () => {
  await factory('gyms', gymA, { memberEmailsEnabled: true }); await factory('gyms', gymB);
  householdA = (await factory('households', gymA, { email: 'payer@example.test' })).id;
  householdOther = (await factory('households', gymA)).id;
  householdB = (await factory('households', gymB)).id;
  memberA = (await factory('members', gymA, { householdId: householdA, email: 'payer@example.test' })).id;
  siblingA = (await factory('members', gymA, { householdId: householdA })).id;
  memberOther = (await factory('members', gymA, { householdId: householdOther })).id;
  memberB = (await factory('members', gymB, { householdId: householdB })).id;
  invoiceA = (await factory('invoices', gymA, { householdId: householdA, status: 'open', number: 1 })).id;
  invoiceSibling = (await factory('invoices', gymA, { householdId: householdA, status: 'open', number: 2 })).id;
  invoiceOther = (await factory('invoices', gymA, { householdId: householdOther })).id;
  invoiceB = (await factory('invoices', gymB, { householdId: householdB })).id;
  await factory('paymentMethods', gymA, { householdId: householdA, processorId: 'pm_private_processor_identifier' });
  await factory('paymentMethods', gymA, { householdId: householdOther });
  await factory('paymentMethods', gymB, { householdId: householdB });
  userId = (await factory('authUser', gymA)).id;
  const messages = JSON.parse(await readFile(new URL('../../../../../locales/en/links/service.json', import.meta.url), 'utf8')) as Record<string, string>;
  delivery = { gymId: gymA, gymName: 'Test Gym', origin: 'https://gym.example.test',
    email, memberEmailsEnabled: true, t: createTranslator({ 'links/service': messages }) };
});
function server(principal: Principal = { kind: 'staff', gymId: gymA, userId, roles: ['owner'] }, gymId = gymA) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { requestId: 'links-test', gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, principal, clock });
    await next();
  });
  app.onError((error, c) => c.json(errorResponse(error, 'links-test'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes: createSignedLinksRoutes(sending) }).mount(app, authorize, new Set());
  return app;
}
function staff(role: StaffRole, gymId = gymA): Principal { return { kind: 'staff', gymId, userId, roles: [role] }; }
const post = (app: ReturnType<typeof server>, path: string, body?: unknown) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});
async function active(purpose: SignedLinkPurposeName): Promise<SignedLinkPrincipal> {
  const created = await service.create(mutation, request(purpose));
  const resolved = await service.resolve(gymA, created.token);
  expect(resolved.status).toBe('active');
  if (resolved.status !== 'active') throw new Error('Expected active link');
  return resolved.principal;
}
const householdScope = (link: SignedLinkPrincipal) => ({ kind: 'signed_link' as const, gymId: link.gymId, linkId: link.linkId, now: clock.now() });

describe('signed link creation and metadata', () => {
  it('refuses waiver links for erased members without exposing foreign members or writing a link or audit', async () => {
    const household = await factory('households', gymA);
    const erased = await factory('members', gymA, { householdId: household.id, anonymizedAt: clock.now() });
    const foreign = await factory('members', gymB, { anonymizedAt: clock.now() });
    const other = await factory('members', gymA, { anonymizedAt: clock.now() });
    const before = await database.forGym(gymA, async tx => ({ links: await tx.select().from(signedLinks).orderBy(asc(signedLinks.id)), audits: await tx.select().from(auditEvents).orderBy(asc(auditEvents.id)) }));
    for (const [memberId, status] of [[erased.id, 409], [foreign.id, 404], [other.id, 404]] as const) {
      const input = { ...request('sign_waiver'), householdId: household.id, memberId };
      expect((await post(server(), '/api/links', input)).status).toBe(status);
      expect((await post(server(), '/api/links/send', { ...input, sendGeneration: uuidv7() })).status).toBe(status);
    }
    expect(await database.forGym(gymA, async tx => ({ links: await tx.select().from(signedLinks).orderBy(asc(signedLinks.id)), audits: await tx.select().from(auditEvents).orderBy(asc(auditEvents.id)) }))).toEqual(before);
  });
  it.each(['onboarding', 'update_card', 'pay_invoice', 'sign_waiver'] as const)('creates a scoped %s credential with only a SHA-256 digest stored', async (purpose) => {
    const result = await service.create(mutation, request(purpose));
    expect(createSignedLinkResponseSchema.safeParse({ data: result }).success).toBe(true);
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [stored] = await database.forGym(gymA, (tx) => tx.select().from(signedLinks).where(eq(signedLinks.id, result.link.id)));
    expect(stored!.tokenHash).toBe(createHash('sha256').update(result.token).digest('hex'));
    expect(stored!.createdAt).toEqual(clock.now());
    expect(result.link.invoiceId).toBe(purpose === 'pay_invoice' ? invoiceA : null);
    expect(result.link.memberId).toBe(purpose === 'sign_waiver' ? memberA : null);
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.targetId, result.link.id)));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'signed_link.created', actorKind: 'system', occurredAt: clock.now(), after: result.link });
    for (const data of [stored, audits, await service.get(gymA, result.link.id), await service.list(gymA)])
      expect(JSON.stringify(data)).not.toContain(result.token);
    for (const data of [audits, result.link, await service.get(gymA, result.link.id), await service.list(gymA)])
      expect(JSON.stringify(data)).not.toMatch(/tokenHash|token_hash/);
    const resolution = await service.resolve(gymA, result.token);
    expect(resolution).toMatchObject({ status: 'active', principal: {
      kind: 'signed_link', gymId: gymA, householdId: householdA, linkId: result.link.id, link: { purpose },
    } });
    expect(JSON.stringify(resolution)).not.toMatch(/tokenHash|token_hash/);
  });
  it('issues fresh independent tokens', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => service.create(mutation, request())));
    expect(new Set(results.map((result) => result.token)).size).toBe(20);
    expect(new Set(results.map((result) => result.link.id)).size).toBe(20);
  });
  it.each(['2026-10-22T12:00:00Z', '2026-10-21T12:00:00Z'])('rejects non-future expiry %s', async (expiresAt) => {
    await expect(service.create(mutation, { ...request(), expiresAt })).rejects.toMatchObject({ code: 'invalid_request' });
  });
  it.each(['onboarding', 'update_card', 'pay_invoice', 'sign_waiver'] as const)('bounds %s creation and sending to 90 days', async purpose => {
    const before = await database.forGym(gymA, async tx => ({ links: await tx.select().from(signedLinks), audits: await tx.select().from(auditEvents) }));
    const limit = clock.now().getTime() + 90 * 86400000;
    const input = { ...request(purpose), expiresAt: new Date(limit + 1).toISOString() };
    for (const path of ['/api/links', '/api/links/send']) {
      const response = await post(server(), path, { ...input, ...(path.endsWith('/send') ? { sendGeneration: uuidv7() } : {}) });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_request', details: { expiresAt: expect.any(Array) } } });
    }
    await expect(service.createMany(mutation, [request(), input])).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await database.forGym(gymA, async tx => ({ links: await tx.select().from(signedLinks), audits: await tx.select().from(auditEvents) }))).toEqual(before);
    const created = await service.create(mutation, { ...input, expiresAt: new Date(limit).toISOString() });
    expect(created.link.expiresAt).toBe(new Date(limit).toISOString());
    expect((await sending.send(mutation, { ...input, expiresAt: new Date(limit).toISOString(), sendGeneration: uuidv7() })).expiresAt).toBe(created.link.expiresAt);
  });
  it('rejects every invalid purpose/resource pairing even for direct service calls', async () => {
    const invalid = [
      { ...request(), invoiceId: invoiceA }, { ...request(), memberId: memberA },
      { ...request('pay_invoice'), memberId: memberA }, { ...request('pay_invoice'), invoiceId: undefined },
      { ...request('sign_waiver'), invoiceId: invoiceA }, { ...request('sign_waiver'), memberId: undefined },
      { ...request('onboarding'), memberId: memberA }, { ...request(), purpose: 'unknown' },
    ];
    for (const input of invalid)
      await expect(service.create(mutation, input as CreateSignedLinkRequest)).rejects.toThrow();
  });
  it('rejects wrong-household, missing, and cross-gym resources without inserting or auditing', async () => {
    const before = await service.list(gymA);
    const cases = [
      { ...request(), householdId: householdB }, { ...request(), householdId: uuidv7() },
      ...[invoiceOther, invoiceB, uuidv7()].map((invoiceId) => ({ ...request('pay_invoice'), invoiceId })),
      ...[memberOther, memberB, uuidv7()].map((memberId) => ({ ...request('sign_waiver'), memberId })),
    ];
    for (const input of cases) await expect(service.create(mutation, input as CreateSignedLinkRequest)).rejects.toMatchObject({ code: 'not_found' });
    expect((await service.list(gymA)).pagination.total).toBe(before.pagination.total);
  });
  it('validates campaign gym and purpose and paginates with all filters', async () => {
    const campaign = await factory('linkCampaigns', gymA, { purpose: 'update_card' });
    const foreign = await factory('linkCampaigns', gymB);
    await expect(service.create(mutation, { ...request(), campaignId: foreign.id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(service.create(mutation, { ...request('pay_invoice'), campaignId: campaign.id })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(service.create(mutation, { ...request(), campaignId: uuidv7() })).rejects.toMatchObject({ code: 'not_found' });
    const created = await Promise.all([service.create(mutation, { ...request(), campaignId: campaign.id }), service.create(mutation, { ...request(), campaignId: campaign.id })]);
    const page = await service.list(gymA, { campaignId: campaign.id, householdId: householdA, purpose: 'update_card', limit: 1, offset: 1 });
    expect(page.pagination).toEqual({ total: 2, limit: 1, offset: 1 });
    expect(page.data).toHaveLength(1);
    expect(created.map((item) => item.link.id)).toContain(page.data[0]!.id);
    expect(signedLinkListResponseSchema.safeParse(page).success).toBe(true);
    expect((await service.list(gymA, { purpose: 'onboarding', campaignId: campaign.id })).data).toEqual([]);
    expect((await service.list(gymB, { campaignId: campaign.id })).data).toEqual([]);
  });
  it('reads only one login\'s unused, unrevoked links of a purpose for a household and invoice, newest first', async () => {
    const payer = (await factory('authUser', gymA)).id, staffUser = (await factory('authUser', gymA)).id;
    const as = (id: string) => ({ gymId: gymA, actor: { kind: 'user', userId: id } } as const);
    // Earlier than every other case's links, which later cases read by recency.
    const initial = clock.now();
    clock.set(new Date(initial.getTime() - 60 * 60_000));
    try {
      const made = async (by: string, input: CreateSignedLinkRequest) => { clock.advance(1000); return (await service.create(as(by), input)).link.id; };
      const onA = { purpose: 'pay_invoice', householdId: householdA, invoiceId: invoiceA, expiresAt: '2026-10-23T12:00:00Z' } as const;
      const onSibling = { ...onA, invoiceId: invoiceSibling };
      const first = await made(payer, onA), used = await made(payer, onA);
      await service.markUsed({ gymId: gymA, linkId: used });
      const sibling = await made(payer, onSibling);
      await made(staffUser, onA);
      await made(payer, request('update_card'));
      await service.revoke(as(payer), await made(payer, onA));
      await made(payer, { ...onA, householdId: householdOther, invoiceId: invoiceOther });
      const input = { householdId: householdA, purpose: 'pay_invoice', createdBy: payer } as const;
      expect((await service.unusedBy(gymA, { ...input, invoiceId: invoiceA })).map(link => link.id)).toEqual([first]);
      expect((await service.unusedBy(gymA, input)).map(link => link.id)).toEqual([sibling, first]);
      expect(await service.unusedBy(gymB, input)).toEqual([]);
    } finally { clock.set(initial); }
  });
  it('dates a login’s next card link after its last one when the clock stands still or is behind', async () => {
    const payer = (await factory('authUser', gymA)).id, other = (await factory('authUser', gymA)).id;
    const input = { purpose: 'update_card', householdId: householdA, expiresAt: '2026-10-23T12:00:00Z' } as const;
    // Earlier than every other case's links, which later cases read by recency.
    const initial = clock.now(), start = initial.getTime() - 2 * 60 * 60_000;
    try {
      const made = async (by: string, at: number) => {
        clock.set(new Date(at));
        return new Date((await service.createCardLink(gymA, by, input)).link.createdAt).getTime() - start;
      };
      expect([await made(payer, start), await made(payer, start), await made(payer, start - 200), await made(other, start - 200),
        await made(payer, start + 1000)]).toEqual([0, 1, 2, -200, 1000]);
    } finally { clock.set(initial); }
  });
});

describe('token lifecycle', () => {
  it('returns not_found for missing, malformed, modified, and cross-gym credentials', async () => {
    const created = await service.create(mutation, request());
    for (const token of ['', 'short', '../' + created.token, 'a'.repeat(257), 'Z' + created.token, 'a'.repeat(43)])
      expect(await service.resolve(gymA, token)).toEqual({ status: 'not_found' });
    expect(await service.resolve(gymB, created.token)).toEqual({ status: 'not_found' });
    await expect(service.get(gymB, created.link.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(service.revoke({ ...mutation, gymId: gymB }, created.link.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(service.markUsed({ gymId: gymB, linkId: created.link.id })).rejects.toMatchObject({ code: 'not_found' });
  });
  it('resolves an active link with its own household\'s reader when asked, and any other link as before', async () => {
    const home = async (language: string | null) => {
      const email = `${uuidv7()}@example.test`, { id } = await factory('households', gymA, { email });
      await factory('members', gymA, { householdId: id, email, language });
      return service.create(mutation, { householdId: id, purpose: 'update_card', expiresAt: request().expiresAt });
    };
    const resolve = (token: string, gymId = gymA) => service.resolve(gymId, token, undefined, { withReader: true });
    const portuguese = await home('pt-BR'), unsaved = await home(null);
    for (const [link, language] of [[portuguese, 'pt-BR'], [unsaved, 'en']] as const) {
      expect(await resolve(link.token)).toMatchObject({ status: 'active', reader: { language } });
      expect((await resolve(link.token) as { reader?: unknown }).reader).toEqual(await service.readerLocale(gymA, link.token));
      expect(await service.resolve(gymA, link.token)).not.toHaveProperty('reader');
    }
    expect(await resolve(portuguese.token, gymB)).toEqual({ status: 'not_found' });
    await service.revoke(mutation, portuguese.link.id);
    expect(await resolve(portuguese.token)).toEqual({ status: 'revoked' });
    await service.markUsed({ gymId: gymA, linkId: unsaved.link.id });
    expect(await resolve(unsaved.token)).toEqual({ status: 'used' });
  });
  it('expires at the exact clock instant, including offset timestamp input', async () => {
    const created = await service.create(mutation, { ...request(), expiresAt: '2026-10-22T05:00:01-07:00' });
    const initial = clock.now();
    try {
      clock.advance(999); expect((await service.resolve(gymA, created.token)).status).toBe('active');
      clock.advance(1); expect(await service.resolve(gymA, created.token)).toEqual({ status: 'expired' });
      await expect(service.markUsed({ gymId: gymA, linkId: created.link.id })).rejects.toMatchObject({ code: 'conflict' });
      await expect(database.forHousehold({ kind: 'signed_link', gymId: gymA, linkId: created.link.id, now: clock.now() }, (q) => q.paymentMethods())).rejects.toThrow();
    } finally { clock.set(initial); }
  });
  it('consumes exactly once under concurrent completion and audits once', async () => {
    const created = await service.create(mutation, request());
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => service.markUsed({ gymId: gymA, linkId: created.link.id })));
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    const failures = results.filter((item) => item.status === 'rejected');
    expect(failures).toHaveLength(11);
    for (const failure of failures) expect(failure.reason).toMatchObject({ code: 'conflict' });
    expect(await service.resolve(gymA, created.token)).toEqual({ status: 'used' });
    expect((await service.get(gymA, created.link.id)).usedAt).toBe(clock.now().toISOString());
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, created.link.id), eq(auditEvents.action, 'signed_link.used'))));
    expect(audits).toHaveLength(1);
    await expect(database.forHousehold({ kind: 'signed_link', gymId: gymA, linkId: created.link.id, now: clock.now() }, (q) => q.paymentMethods())).rejects.toThrow();
  });
  it('revokes idempotently, audits the staff actor and rejects later use', async () => {
    const created = await service.create(mutation, request());
    const actor = { gymId: gymA, actor: { kind: 'user', userId } } as const;
    const results = await Promise.all([service.revoke(actor, created.link.id), service.revoke(actor, created.link.id)]);
    expect(results[0]).toEqual(results[1]);
    expect(await service.resolve(gymA, created.token)).toEqual({ status: 'revoked' });
    await expect(service.markUsed({ gymId: gymA, linkId: created.link.id })).rejects.toMatchObject({ code: 'conflict' });
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, created.link.id), eq(auditEvents.action, 'signed_link.revoked'))));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorKind: 'user', actorUserId: userId, occurredAt: clock.now() });
    await expect(database.forHousehold({ kind: 'signed_link', gymId: gymA, linkId: created.link.id, now: clock.now() }, (q) => q.paymentMethods())).rejects.toThrow();
  });
  it('returns a used link unchanged on repeated revocation without an audit', async () => {
    const created = await service.create(mutation, request());
    await service.markUsed({ gymId: gymA, linkId: created.link.id });
    const before = await service.get(gymA, created.link.id);
    const stored = await database.forGym(gymA, tx => tx.select().from(signedLinks).where(eq(signedLinks.id, created.link.id)));
    const audits = () => database.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, created.link.id)).orderBy(asc(auditEvents.id)));
    const beforeAudits = await audits();
    const actor = { gymId: gymA, actor: { kind: 'user', userId } } as const;
    expect(await Promise.all([service.revoke(actor, created.link.id), service.revoke(actor, created.link.id)]))
      .toEqual([before, before]);
    expect(await service.resolve(gymA, created.token)).toEqual({ status: 'used' });
    expect(await database.forGym(gymA, tx => tx.select().from(signedLinks).where(eq(signedLinks.id, created.link.id)))).toEqual(stored);
    expect(await audits()).toEqual(beforeAudits);
  });
  it('serializes a revoke/use race so revoked links cannot subsequently be used', async () => {
    const created = await service.create(mutation, request());
    await Promise.allSettled([service.revoke(mutation, created.link.id), service.markUsed({ gymId: gymA, linkId: created.link.id })]);
    expect((await service.resolve(gymA, created.token)).status).not.toBe('active');
    await expect(service.markUsed({ gymId: gymA, linkId: created.link.id })).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('resolved principals and real household authorization', () => {
  it('pay_invoice reaches only the bound invoice, including against sibling invoices in the same household', async () => {
    const link = await active('pay_invoice'), scope = householdScope(link);
    expect(link.link).toEqual({ purpose: 'pay_invoice', invoiceId: invoiceA });
    expect((await database.forHousehold(scope, (q) => q.invoice(invoiceA))).map((row) => row.id)).toEqual([invoiceA]);
    for (const id of [invoiceSibling, invoiceOther, invoiceB]) expect(await database.forHousehold(scope, (q) => q.invoice(id))).toEqual([]);
    for (const query of [(q: HouseholdReads) => q.members(), (q: HouseholdReads) => q.paymentMethods(), (q: HouseholdReads) => q.household(),
      (q: HouseholdReads) => q.waiverTemplates(), (q: HouseholdReads) => q.attendanceCount({})])
      await expect(database.forHousehold(scope, async (q): Promise<unknown> => query(q))).rejects.toThrow();
  });
  it('sign_waiver reaches only the bound member and never cards, household profile, or invoices', async () => {
    const link = await active('sign_waiver'), scope = householdScope(link);
    expect(link.link).toEqual({ purpose: 'sign_waiver', memberId: memberA });
    expect((await database.forHousehold(scope, (q) => q.members())).map((row) => row.id)).toEqual([memberA]);
    for (const id of [siblingA, memberOther, memberB]) expect(await database.forHousehold(scope, (q) => q.member(id))).toEqual([]);
    for (const query of [(q: HouseholdReads) => q.invoicePage({}, firstPage), (q: HouseholdReads) => q.paymentMethods(),
      (q: HouseholdReads) => q.household(), (q: HouseholdReads) => q.rankHistory(memberA)])
      await expect(database.forHousehold(scope, async (q): Promise<unknown> => query(q))).rejects.toThrow();
  });
  it('update_card reaches only masked cards in its household', async () => {
    const scope = householdScope(await active('update_card'));
    const cards = await database.forHousehold(scope, (q) => q.paymentMethods());
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards)).not.toContain('private_processor_identifier');
    for (const query of [(q: HouseholdReads) => q.members(), (q: HouseholdReads) => q.invoicePage({}, firstPage),
      (q: HouseholdReads) => q.household(), (q: HouseholdReads) => q.waiverTemplates()])
      await expect(database.forHousehold(scope, async (q): Promise<unknown> => query(q))).rejects.toThrow();
  });
  it('onboarding reaches household members and cards while denying invoices and profiles', async () => {
    const scope = householdScope(await active('onboarding'));
    expect((await database.forHousehold(scope, (q) => q.members())).map((row) => row.id).sort()).toEqual([memberA, siblingA].sort());
    for (const id of [memberOther, memberB]) expect(await database.forHousehold(scope, (q) => q.member(id))).toEqual([]);
    expect(await database.forHousehold(scope, (q) => q.paymentMethods())).toHaveLength(1);
    for (const query of [(q: HouseholdReads) => q.invoicePage({}, firstPage), (q: HouseholdReads) => q.household(),
      (q: HouseholdReads) => q.bookingPage({ memberId: memberA }, firstPage)])
      await expect(database.forHousehold(scope, async (q): Promise<unknown> => query(q))).rejects.toThrow();
  });
  it('reloads database authorization even if a caller fabricates display metadata', async () => {
    const link = await active('pay_invoice');
    const forged = { ...link, householdId: householdOther, link: { purpose: 'onboarding' as const } };
    expect(await database.forHousehold(householdScope(forged), (q) => q.invoice(invoiceOther))).toEqual([]);
    await expect(database.forHousehold(householdScope(forged), (q) => q.members())).rejects.toThrow();
    await expect(database.forHousehold({ ...householdScope(link), gymId: gymB }, (q) => q.invoicePage({}, firstPage))).rejects.toThrow();
  });
});

describe('signed link HTTP contracts and permissions', () => {
  it.each(staffRoles)('checks every endpoint for %s and returns only contract metadata', async (role) => {
    const app = server(staff(role)), allowed = role !== 'coach';
    const created = await service.create(mutation, request());
    const results = [
      [await post(app, '/api/links', request()), createSignedLinkResponseSchema],
      [await post(app, '/api/links/send', sendRequest()), signedLinkResponseSchema],
      [await app.request('/api/links?limit=1'), signedLinkListResponseSchema],
      [await app.request(`/api/links/${created.link.id}`), signedLinkResponseSchema],
      [await post(app, `/api/links/${created.link.id}/revoke`), signedLinkResponseSchema],
    ] as const;
    for (const [response, schema] of results) {
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(schema.safeParse(await response.json()).success).toBe(true);
      }
    }
    expect((await post(app, '/api/links', {})).status).toBe(allowed ? 400 : 403);
    expect((await post(app, '/api/links/send', {})).status).toBe(allowed ? 400 : 403);
  });
  it('denies anonymous and other principal kinds before validation on every route', async () => {
    const principals: Principal[] = [
      { kind: 'anonymous' }, { kind: 'kiosk', gymId: gymA, deviceId: uuidv7() },
      { kind: 'member', userId, scope: { gymId: gymA, householdId: householdA, role: 'payer' } },
      await active('update_card'), staff('owner', gymB),
    ];
    for (const principal of principals) {
      const app = server(principal), status = principal.kind === 'anonymous' ? 401 : 403;
      expect((await post(app, '/api/links', {})).status).toBe(status);
      expect((await post(app, '/api/links/send', {})).status).toBe(status);
      expect((await app.request('/api/links?limit=bad')).status).toBe(status);
      expect((await app.request('/api/links/bad')).status).toBe(status);
      expect((await post(app, '/api/links/bad/revoke')).status).toBe(status);
    }
  });
  it('returns 404 for other-gym targets through create, send, get, and revoke and excludes them from lists', async () => {
    const app = server(staff('owner'));
    const foreign = await service.create({ ...mutation, gymId: gymB }, { ...request(), householdId: householdB });
    for (const path of ['/api/links', '/api/links/send']) {
      const send = path.endsWith('/send') ? { sendGeneration: uuidv7() } : {};
      expect((await post(app, path, { ...send, ...request(), householdId: householdB })).status).toBe(404);
      expect((await post(app, path, { ...send, ...request('pay_invoice'), invoiceId: invoiceB })).status).toBe(404);
      expect((await post(app, path, { ...send, ...request('sign_waiver'), memberId: memberB })).status).toBe(404);
    }
    expect((await app.request(`/api/links/${foreign.link.id}`)).status).toBe(404);
    expect((await post(app, `/api/links/${foreign.link.id}/revoke`)).status).toBe(404);
    const list = await app.request(`/api/links?householdId=${householdB}`);
    expect(list.status).toBe(200); expect(await list.json()).toMatchObject({ data: [], pagination: { total: 0 } });
    expect((await service.resolve(gymB, foreign.token)).status).toBe('active');
  });
  it('uses a configured canonical origin for email and never exposes the secret through send or metadata reads', async () => {
    const result = await post(server(), '/api/links/send', sendRequest());
    expect(result.status).toBe(200);
    const body = signedLinkResponseSchema.parse(await result.json());
    const message = email.messages.at(-1)!;
    expect(message.to).toBe('payer@example.test');
    for (const format of [message.text, message.html]) {
      expect(format).not.toContain('This email replaces');
      expect(format).not.toContain('links/campaigns:replacementNotice');
    }
    const token = /https:\/\/gym[.]example[.]test\/l\/([A-Za-z0-9_-]+)/.exec(message.text)![1]!;
    expect((await service.resolve(gymA, token)).status).toBe('active');
    expect(JSON.stringify(body)).not.toContain(token);
    expect(JSON.stringify(await service.get(gymA, body.data.id))).not.toContain(token);
  });
});

describe('email failure and suppression', () => {
  it.each(['paid', 'void', 'draft', 'refunded', 'partially_refunded'])('refuses sends for %s invoices before checking their amount', async status => {
    const gymId = uuidv7(); await factory('gyms', gymId, { memberEmailsEnabled: true });
    const home = await factory('households', gymId, { email: 'payer@example.test' });
    const before = email.messages.length;
    for (const amountCents of [0, 30, 1000]) {
      const invoice = await factory('invoices', gymId, { householdId: home.id, status, amountCents, number: status === 'draft' ? null : amountCents + 1 });
      await expect(sending.send({ ...mutation, gymId }, { sendGeneration: uuidv7(), purpose: 'pay_invoice', householdId: home.id,
        invoiceId: invoice.id, expiresAt: request().expiresAt }))
        .rejects.toMatchObject({ code: 'conflict', status: 409, message: 'Invoice cannot be paid', details: { reason: ['not_payable'] } });
    }
    expect((await service.list(gymId)).pagination.total).toBe(0);
    expect(email.messages).toHaveLength(before);
  });
  it.each(['USD', 'KWD'])('refuses a shared zero %s invoice link without minting a credential', async currency => {
    const gymId = uuidv7(); await factory('gyms', gymId, { currency });
    const home = await factory('households', gymId);
    const invoice = await factory('invoices', gymId, { householdId: home.id, amountCents: 0, status: 'open', number: 1 });
    await expect(service.create({ ...mutation, gymId }, { purpose: 'pay_invoice', householdId: home.id,
      invoiceId: invoice.id, expiresAt: request().expiresAt })).rejects.toMatchObject({ code: 'conflict', details: { reason: ['zero_invoice'] } });
    expect((await service.list(gymId)).pagination.total).toBe(0);
  });
  it.each([[32, 'CAD'], [1255, 'KWD']] as const)('emails manual payment instructions for %s %s without a card link', async (amountCents, currency) => {
    const gymId = uuidv7(); await factory('gyms', gymId, { currency, memberEmailsEnabled: true });
    const home = await factory('households', gymId, { email: 'payer@example.test' });
    await factory('members', gymId, { householdId: home.id, email: home.email });
    const invoice = await factory('invoices', gymId, { householdId: home.id, amountCents, status: 'open', number: 50 });
    const checkedSending = createSignedLinksService({ scope: database.forGym, clock, delivery: {
      async prepare() { return { ...delivery, gymId, email: { async sendEmail(message) {
        expect((await service.list(gymId)).data.every(row => row.revokedAt !== null)).toBe(true);
        return email.sendEmail(message);
      } } }; },
    } });
    const result = await checkedSending.send({ ...mutation, gymId }, { sendGeneration: uuidv7(), purpose: 'pay_invoice', householdId: home.id, invoiceId: invoice.id, expiresAt: request().expiresAt });
    const message = email.messages.at(-1)!;
    expect(message.text).toContain('Contact the gym to arrange a manual payment');
    expect(message.text).not.toContain('/l/');
    expect(message.html).not.toContain('/l/');
    expect(result.revokedAt).toBe(clock.now().toISOString());
    const rows = (await service.list(gymId)).data;
    expect(rows).toHaveLength(1);
    expect(rows.every(row => row.revokedAt !== null)).toBe(true);
    const audits = await database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, result.id)));
    expect(audits.map(row => row.action).sort()).toEqual(['signed_link.created', 'signed_link.revoked']);
  });
  it.each(['USD', 'KWD'])('refuses a zero %s invoice send before minting a link or sending email', async currency => {
    const gymId = uuidv7(); await factory('gyms', gymId, { currency, memberEmailsEnabled: true });
    const home = await factory('households', gymId, { email: 'payer@example.test' });
    const invoice = await factory('invoices', gymId, { householdId: home.id, amountCents: 0, status: 'open', number: 1 });
    const before = email.messages.length;
    await expect(sending.send({ ...mutation, gymId }, { sendGeneration: uuidv7(), purpose: 'pay_invoice', householdId: home.id,
      invoiceId: invoice.id, expiresAt: request().expiresAt })).rejects.toMatchObject({ code: 'conflict',
      message: 'No payment is needed', details: { reason: ['zero_invoice'] } });
    expect((await service.list(gymId)).pagination.total).toBe(0);
    expect(email.messages).toHaveLength(before);
  });
  it('revokes the link when delivery finds the amount changed after the check and omits its URL', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId, { currency: 'USD', memberEmailsEnabled: true });
    const home = await factory('households', gymId, { email: 'payer@example.test' });
    await factory('members', gymId, { householdId: home.id, email: home.email });
    const invoice = await factory('invoices', gymId, { householdId: home.id, amountCents: 5000, status: 'open', number: 1 });
    let transactions = 0;
    const scope: typeof database.forGym = async (id, fn) => {
      // The first transaction is send's check, so this edit lands just before delivery reads the invoice.
      if (++transactions === 2) await database.forGym(id, tx => tx.update(invoices).set({ amountCents: 30 }).where(eq(invoices.id, invoice.id)));
      return database.forGym(id, fn);
    };
    const racing = createSignedLinksService({ scope, clock, delivery: { async prepare() { return { ...delivery, gymId }; } } });
    const result = await racing.send({ ...mutation, gymId }, { sendGeneration: uuidv7(), purpose: 'pay_invoice', householdId: home.id, invoiceId: invoice.id, expiresAt: request().expiresAt });
    expect(email.messages.at(-1)!.text).toContain('Contact the gym to arrange a manual payment');
    expect(email.messages.at(-1)!.text).not.toContain('/l/');
    expect(result.revokedAt).toBe(clock.now().toISOString());
    expect((await service.list(gymId)).data.every(row => row.revokedAt !== null)).toBe(true);
  });
  it.each([
    ['paid', { status: 'paid' as const }, { code: 'conflict', status: 409, message: 'Invoice cannot be paid', details: { reason: ['not_payable'] } }],
    ['void', { status: 'void' as const }, { code: 'conflict', status: 409, message: 'Invoice cannot be paid', details: { reason: ['not_payable'] } }],
    ['zero', { amountCents: 0 }, { code: 'conflict', status: 409, message: 'No payment is needed', details: { reason: ['zero_invoice'] } }],
    ['gone', null, { code: 'not_found', status: 404, message: 'Invoice not found' }],
  ] as const)('answers the same refusal and revokes without emailing when a pay_invoice invoice becomes %s mid-send', async (kind, update, expected) => {
    const gymId = uuidv7(); await factory('gyms', gymId, { currency: 'USD', memberEmailsEnabled: true });
    const home = await factory('households', gymId, { email: 'payer@example.test' });
    await factory('members', gymId, { householdId: home.id, email: home.email });
    const invoice = await factory('invoices', gymId, { householdId: home.id, amountCents: 5000, status: 'open', number: 1 });
    let minted = false;
    const scope: typeof database.forGym = async (id, fn) => {
      const result = await database.forGym(id, tx => fn(minted && kind === 'gone' ? hideInvoices(tx) : tx));
      if (!minted && (await database.forGym(id, tx => tx.select({ id: signedLinks.id }).from(signedLinks))).length > 0) {
        minted = true;
        if (update) await database.forGym(id, tx => tx.update(invoices).set(update).where(eq(invoices.id, invoice.id)));
      }
      return result;
    };
    const racing = createSignedLinksService({ scope, clock, delivery: { async prepare() { return { ...delivery, gymId }; } } });
    const sendInput = { sendGeneration: uuidv7(), purpose: 'pay_invoice' as const, householdId: home.id, invoiceId: invoice.id, expiresAt: request().expiresAt };
    const before = email.messages.length;
    await expect(racing.send({ ...mutation, gymId }, sendInput)).rejects.toMatchObject(expected);
    expect(email.messages).toHaveLength(before);
    expect((await service.list(gymId)).data[0]!.revokedAt).not.toBeNull();
    await expect(racing.send({ ...mutation, gymId }, sendInput)).rejects.toMatchObject(
      kind === 'gone' ? { code: 'not_found', status: 404 } : expected,
    );
    expect(email.messages).toHaveLength(before);
    expect((await service.list(gymId)).pagination.total).toBe(1);
  });
  it.each([
    ['paid', 'conflict', { code: 'conflict', status: 409, details: { reason: ['not_payable'] } }],
    ['gone', 'not_found', { code: 'not_found', status: 404 }],
  ] as const)('keeps delivery_failed when the revoke fails after a pay_invoice invoice is %s mid-send, and still releases the send', async (kind, refusal, retried) => {
    const gymId = uuidv7(); await factory('gyms', gymId, { currency: 'USD', memberEmailsEnabled: true });
    const home = await factory('households', gymId, { email: 'payer@example.test' });
    await factory('members', gymId, { householdId: home.id, email: home.email });
    const invoice = await factory('invoices', gymId, { householdId: home.id, amountCents: 5000, status: 'open', number: 1 });
    let minted = false, failRevoke = false;
    const scope: typeof database.forGym = async (id, fn) => {
      // Only the revoke, the first transaction after the refusal, fails; the release that follows it runs.
      if (failRevoke) { failRevoke = false; throw new Error('revoke failed'); }
      try {
        const result = await database.forGym(id, tx => fn(minted && kind === 'gone' ? hideInvoices(tx) : tx));
        if (!minted && (await database.forGym(id, tx => tx.select({ id: signedLinks.id }).from(signedLinks))).length > 0) {
          minted = true;
          if (kind === 'paid') await database.forGym(id, tx => tx.update(invoices).set({ status: 'paid' }).where(eq(invoices.id, invoice.id)));
        }
        return result;
      } catch (error) {
        if (minted && error instanceof AppError && error.code === refusal) failRevoke = true;
        throw error;
      }
    };
    const racing = createSignedLinksService({ scope, clock, delivery: { async prepare() { return { ...delivery, gymId }; } } });
    const sendInput = { sendGeneration: uuidv7(), purpose: 'pay_invoice' as const, householdId: home.id, invoiceId: invoice.id, expiresAt: request().expiresAt };
    const before = email.messages.length;
    await expect(racing.send({ ...mutation, gymId }, sendInput))
      .rejects.toMatchObject({ code: 'unavailable', status: 503, details: { reason: ['delivery_failed'] } });
    expect(email.messages).toHaveLength(before);
    // Released: the same generation runs again and is refused, rather than replaying the first link.
    await expect(racing.send({ ...mutation, gymId }, sendInput)).rejects.toMatchObject(retried);
    expect(email.messages).toHaveLength(before);
  });
  it('does not mint or send for a manual invoice or a waiver member outside the requested gym or household', async () => {
    const before = email.messages.length, total = (await service.list(gymA)).pagination.total;
    for (const input of [
      { ...request('pay_invoice'), householdId: householdA, invoiceId: invoiceOther },
      { ...request('pay_invoice'), householdId: householdB, invoiceId: invoiceB },
      { ...request('sign_waiver'), householdId: householdA, memberId: memberOther },
      { ...request('sign_waiver'), householdId: householdA, memberId: memberB },
    ]) await expect(sending.send(mutation, { ...input, sendGeneration: uuidv7() })).rejects.toMatchObject({ code: 'not_found' });
    expect(email.messages).toHaveLength(before);
    expect((await service.list(gymA)).pagination.total).toBe(total);
  });
  it('requires explicit delivery configuration and does not mint a token when absent', async () => {
    const before = (await service.list(gymA)).pagination.total;
    await expect(service.send(mutation, sendRequest())).rejects.toMatchObject({ code: 'unavailable', details: { reason: ['delivery_unavailable'] } });
    expect((await service.list(gymA)).pagination.total).toBe(before);
  });
  it('does not prepare or deliver email inside a transaction', async () => {
    await expect(runInTransaction(() => sending.send(mutation, sendRequest()))).rejects.toThrow();
  });
  it.each(['transport', 'suppressed'] as const)('revokes the fresh token on %s failure and hides transport errors', async (failure) => {
    email.respondNext(failure === 'transport' ? new DeliveryError('not_accepted', 'SMTP private credentials') : { status: 'suppressed', reason: 'opt_out' });
    await expect(sending.send(mutation, sendRequest())).rejects.toMatchObject({ code: 'unavailable', message: 'Signed link email was not delivered',
      details: { reason: [failure === 'transport' ? 'delivery_failed' : 'recipient_suppressed'] } });
    const newest = (await service.list(gymA, { limit: 1 })).data[0]!;
    expect(newest.revokedAt).toBe(clock.now().toISOString());
    expect(newest.usedAt).toBeNull();
  });
  it('reports email_disabled when the transport suppresses for a disabled switch', async () => {
    email.respondNext({ status: 'suppressed', reason: 'disabled' });
    await expect(sending.send(mutation, sendRequest())).rejects.toMatchObject({ code: 'unavailable', details: { reason: ['email_disabled'] } });
    expect((await service.list(gymA, { limit: 1 })).data[0]!.revokedAt).not.toBeNull();
  });
  it('reports delivery_unavailable when preparation finds no SMTP, before creating a credential', async () => {
    const unconfigured = createSignedLinksService({ scope: database.forGym, clock, delivery: {
      async prepare() { throw new AppError('unavailable', 'Email is not configured for this gym'); },
    } });
    const before = (await service.list(gymA)).pagination.total;
    await expect(unconfigured.send(mutation, sendRequest()))
      .rejects.toMatchObject({ code: 'unavailable', message: 'Email is not configured for this gym', details: { reason: ['delivery_unavailable'] } });
    expect((await service.list(gymA)).pagination.total).toBe(before);
  });
  it.each([
    [{ origin: 'https://evil.test/path' }, 'delivery_unavailable'],
    [{ origin: 'https://user:pass@evil.test' }, 'delivery_unavailable'],
    [{ origin: 'javascript:alert(1)' }, 'delivery_unavailable'],
    [{ gymId: gymB }, 'delivery_unavailable'],
    [{ memberEmailsEnabled: false }, 'email_disabled'],
  ] as const)('rejects invalid configuration before creating a credential: %j', async (changes, reason) => {
    const configured = createSignedLinksService({ scope: database.forGym, clock, delivery: { async prepare() { return { ...delivery, ...changes }; } } });
    const before = (await service.list(gymA)).pagination.total;
    await expect(configured.send(mutation, sendRequest())).rejects.toMatchObject({ code: 'unavailable', details: { reason: [reason] } });
    expect((await service.list(gymA)).pagination.total).toBe(before);
  });
  it('reports email_disabled and revokes when member email is turned off during send', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId, { memberEmailsEnabled: false });
    const home = await factory('households', gymId, { email: 'payer@example.test' });
    const toggled = createSignedLinksService({ scope: database.forGym, clock, delivery: {
      async prepare() { return { ...delivery, gymId, memberEmailsEnabled: true }; },
    } });
    const before = email.messages.length;
    await expect(toggled.send({ ...mutation, gymId }, { ...sendRequest(), householdId: home.id }))
      .rejects.toMatchObject({ code: 'unavailable', details: { reason: ['email_disabled'] } });
    expect(email.messages).toHaveLength(before);
    expect((await service.list(gymId, { householdId: home.id })).data[0]!.revokedAt).not.toBeNull();
  });
  it.each([{ emailOptOut: true }, { emailDeliverable: false }])('respects member suppression %j and revokes the undisclosed credential', async (flags) => {
    const household = await factory('households', gymA, { email: 'suppressed@example.test' });
    await factory('members', gymA, { householdId: household.id, email: household.email, ...flags });
    const before = email.messages.length;
    await expect(sending.send(mutation, { ...sendRequest(), householdId: household.id }))
      .rejects.toMatchObject({ code: 'unavailable', details: { reason: ['recipient_suppressed'] } });
    expect(email.messages).toHaveLength(before);
    expect((await service.list(gymA, { householdId: household.id })).data[0]!.revokedAt).not.toBeNull();
  });
  it('refuses missing household email without sending to a fallback member', async () => {
    const before = email.messages.length;
    await expect(sending.send(mutation, { ...sendRequest(), householdId: householdOther }))
      .rejects.toMatchObject({ code: 'unavailable', details: { reason: ['household_email_missing'] } });
    expect(email.messages).toHaveLength(before);
  });
});
