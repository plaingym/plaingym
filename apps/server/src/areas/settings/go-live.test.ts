// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { auditEvents, gyms, uuidv7, writeAudit, RevisionConflictError } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import { goLiveChecklistResponseSchema } from '@plaingym/shared/contracts';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { authorize } from '../staff/auth.permissions.js';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { encryptSecret, parseEncryptionKey } from '../../core/secrets.js';
import { createGoLiveService } from './go-live.js';
import { createRestoreCheckLease } from '../health/restore.billing-lease.js';
import { createGoLiveRoutes } from './go-live.routes.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-10-22T12:00:00Z');
const smtpConfigured = vi.fn(async (gymId: string) => { assertNoTransaction('go-live SMTP check'); return gymId === gymA; });
const lease = createRestoreCheckLease(() => database.appUrl);
const service = createGoLiveService({ scope: database.forGym, clock, smtpConfigured, restoreCheckLease: lease });
const gymA = uuidv7(), gymB = uuidv7();
let userId: string;
beforeAll(async () => {
  const key = parseEncryptionKey('aa'.repeat(32));
  await factory('gyms', gymA, { name: 'Gym A', stripeConfig: encryptSecret(key, { secretClass: 'stripe_config', owner: gymA }, 'rk_test_private'),
    backupPublicKey: 'age1publickey', backupDestination: { endpoint: 'https://s3.example.test', region: 'auto', bucket: 'backups' },
    settings: { setup: { completedSteps: [0, 1, 2, 3, 4, 5, 6, 7, 8], completed: true }, privateConfig: 'secret',
      modules: { website: { email: 'hello@gym-a.example.test' } } } });
  await factory('gyms', gymB, { name: 'Gym B', settings: { setup: { completedSteps: [0, 1], completed: false } } });
  userId = (await factory('authUser', gymA)).id;
  await factory('members', gymA, { firstName: 'Ana', lastName: 'Silva' });
  await factory('classTemplates', gymA);
  await factory('members', gymB, { firstName: 'Erased', lastName: 'Member', anonymizedAt: clock.now() });
});
function server(role: StaffRole, gymId = gymA, principalGym = gymId) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() },
      principal: { kind: 'staff', gymId: principalGym, userId, roles: [role] }, clock, requestId: 'test' }); await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: createGoLiveRoutes(service) }).mount(app, authorize, new Set());
  return app;
}
const patch = (app: ReturnType<typeof server>, body: unknown) => app.request('/api/settings/go-live', {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const status = (checklist: Awaited<ReturnType<typeof service.checklist>>) => Object.fromEntries(checklist.items.map((item) => [item.id, item.status]));

describe('go-live switches and checklist', () => {
  it.each([['CAD', true, true], ['USD', true, false], ['CAD', false, false]] as const)('shows the PAD email note for %s with bank debits %s', async (currency, bankDebitsEnabled, shown) => {
    const gymId = uuidv7();
    await factory('gyms', gymId, { currency, bankDebitsEnabled });
    const stripe = (await service.checklist(gymId)).items.find(item => item.id === 'stripe_ready')!;
    expect(stripe.message.includes("Keep Stripe's pre-authorized debit emails on")).toBe(shown);
    expect(stripe.status).toBe('needs_attention');
  });
  it('reports readiness from this gym only and never exposes credentials', async () => {
    const a = await service.checklist(gymA), b = await service.checklist(gymB);
    expect(status(a)).toEqual({ gym_details: 'ready', members_imported: 'ready', schedule_ready: 'ready', stripe_ready: 'ready',
      cards_collected: 'not_applicable', waivers_signed: 'not_applicable', online_joining: 'needs_attention', public_contact: 'ready', smtp_ready: 'ready', sms_ready: 'not_applicable', backup_ready: 'ready',
      webhook_ready: 'needs_attention', reconciliation_complete: 'ready', past_due_dates: 'ready' });
    // Gym B has an unfinished wizard, only an erased member, and nothing configured; gym A's rows never count.
    expect(status(b)).toMatchObject({ gym_details: 'needs_attention', members_imported: 'needs_attention', schedule_ready: 'needs_attention',
      stripe_ready: 'needs_attention', public_contact: 'needs_attention', smtp_ready: 'needs_attention', backup_ready: 'needs_attention' });
    expect(a.items.every((item) => item.message && !item.message.includes(':'))).toBe(true);
    expect(JSON.stringify(a)).not.toMatch(/rk_test|privateConfig|secret|age1/);
    expect(a).toMatchObject({ billingEnabled: false, memberEmailsEnabled: false });
    await expect(service.checklist(uuidv7())).rejects.toMatchObject({ code: 'not_found' });
  });
  it.each(staffRoles)('allows only go-live managers to read and change the switches (%s)', async (role) => {
    const app = server(role), allowed = role === 'owner' || role === 'admin';
    const read = await app.request('/api/settings/go-live');
    expect(read.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(goLiveChecklistResponseSchema.safeParse(await read.json()).success).toBe(true);
    expect((await patch(app, {})).status).toBe(allowed ? 400 : 403);
    expect((await app.request('/api/settings/go-live/reconciliation', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(allowed ? 400 : 403);
    const { revision, memberEmailsEnabled } = await service.checklist(gymA);
    const changed = await patch(app, { revision, memberEmailsEnabled: !memberEmailsEnabled });
    expect(changed.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(goLiveChecklistResponseSchema.parse(await changed.json()).data.memberEmailsEnabled).toBe(!memberEmailsEnabled);
    const latest = await service.checklist(gymA);
    expect((await patch(app, { revision: latest.revision, memberSmsEnabled: false })).status).toBe(allowed ? 200 : 403);
  });
  it('denies another gym principal and leaves that gym untouched', async () => {
    const app = server('owner', gymB, gymA), before = await service.checklist(gymB);
    expect((await app.request('/api/settings/go-live')).status).toBe(403);
    expect((await patch(app, { revision: before.revision, billingEnabled: true })).status).toBe(403);
    expect((await app.request('/api/settings/go-live/reconciliation', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: before.revision, restoreId: uuidv7() }) })).status).toBe(403);
    expect(await service.checklist(gymB)).toEqual(before);
    const own = await server('owner', gymB).request('/api/settings/go-live');
    expect(goLiveChecklistResponseSchema.parse(await own.json()).data).toEqual(before);
  });
  it('compares revisions and audits only the switches in the same transaction', async () => {
    const before = await service.checklist(gymA);
    const after = await service.update({ gymId: gymA, actor: { kind: 'user', userId } },
      { revision: before.revision, billingEnabled: true, memberEmailsEnabled: false });
    expect(after).toMatchObject({ revision: before.revision + 1, billingEnabled: true, memberEmailsEnabled: false });
    const [row] = await database.forGym(gymA, (tx) => tx.select().from(gyms).where(eq(gyms.id, gymA)));
    expect(row).toMatchObject({ billingEnabled: true, memberEmailsEnabled: false, updatedAt: clock.now() });
    expect((await patch(server('owner'), { revision: before.revision, billingEnabled: false })).status).toBe(409);
    await expect(service.update({ gymId: gymA, actor: { kind: 'system' } }, { revision: before.revision, billingEnabled: false }))
      .rejects.toBeInstanceOf(RevisionConflictError);
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'settings.go_live.updated')));
    const last = audits.at(-1)!;
    expect(last).toMatchObject({ actorKind: 'user', actorUserId: userId, targetId: gymA,
      before: { billingEnabled: false, memberEmailsEnabled: before.memberEmailsEnabled }, after: { billingEnabled: true, memberEmailsEnabled: false } });
    expect(JSON.stringify(audits)).not.toMatch(/rk_test|privateConfig|age1/);
    expect((await service.checklist(gymB)).billingEnabled).toBe(false);
  });
});

describe('restore check reruns', () => {
  /** A gym restored from a snapshot, with the check's markers written as the billing runner writes them. */
  async function restoredGym() {
    const gymId = uuidv7(); await factory('gyms', gymId);
    const restore = await database.forGym(gymId, (tx) => writeAudit(tx, { gymId, actorKind: 'system', action: 'restore.completed',
      targetType: 'gym', targetId: gymId, occurredAt: clock.now() }));
    await factory('gymRestores', gymId, { id: restore.id, restoreAuditId: restore.id, completedAt: restore.occurredAt });
    await database.forGym(gymId, (tx) => writeAudit(tx, { gymId, actorKind: 'system', action: 'billing.runner.restore_requested',
      targetType: 'restore', targetId: restore.id, after: { snapshotAt: '2026-10-20T12:00:00.000Z' }, occurredAt: clock.now() }));
    return { gymId, restoreId: restore.id };
  }
  const start = (gymId: string, restoreId: string, at: Date) => database.forGym(gymId, (tx) => writeAudit(tx, { gymId, actorKind: 'system',
    action: 'billing.runner.restore_check_started', targetType: 'restore', targetId: restoreId, occurredAt: at }));
  const finish = (gymId: string, checkId: string, at: Date) => database.forGym(gymId, (tx) => writeAudit(tx, { gymId, actorKind: 'system',
    action: 'billing.runner.restore_checked', targetType: 'restore_check', targetId: checkId, occurredAt: at, after: { inspected: 1, unresolved: 0 } }));
  const busy = { code: 'conflict', details: { restoreId: ['check_running'] } };

  it('refuses a rerun while another for the same restore is running, before or after its check starts, and allows one once it is done', async () => {
    const { gymId, restoreId } = await restoredGym(), local = new TestClock('2026-10-22T12:00:00Z');
    let release!: () => void, entered!: () => void;
    const began = new Promise<void>((resolve) => { entered = resolve; }), held = new Promise<void>((resolve) => { release = resolve; });
    // The first check waits before it records its start, as a check does while it resolves its provider.
    const restoreCheck = vi.fn(async (id: string, _at: Date, restore: string) => {
      if (restoreCheck.mock.calls.length === 1) { entered(); await held; }
      const check = await start(id, restore, local.now()); await finish(id, check.id, local.now());
      return { inspected: 1, readyForOwnerReview: true, issues: [] };
    });
    const reruns = createGoLiveService({ scope: database.forGym, clock: local, smtpConfigured, restoreCheck, restoreCheckLease: lease });
    const context = { gymId, actor: { kind: 'user' as const, userId } }, { revision } = await reruns.checklist(gymId);
    const first = reruns.rerunReconciliation(context, { revision, restoreId });
    await began;
    local.advance(16 * 60_000); // A live lease has no fifteen-minute expiry.
    await expect(reruns.rerunReconciliation(context, { revision, restoreId })).rejects.toMatchObject(busy);
    release();
    expect((await first).restoreReconciliation).toMatchObject({ restoreId, unresolved: 0 });
    // Once the first has its result, a rerun starts its own check.
    await reruns.rerunReconciliation(context, { revision, restoreId });
    expect(restoreCheck).toHaveBeenCalledTimes(2);
    const requested = await database.forGym(gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'settings.go_live.reconciliation_requested')));
    expect(requested).toHaveLength(2);
  });
  it('allows a rerun immediately after a failed check or an abandoned audit marker', async () => {
    const { gymId, restoreId } = await restoredGym(), local = new TestClock('2026-10-22T12:00:00Z');
    const restoreCheck = vi.fn(async () => { throw new Error('Charge runner is not configured'); });
    const reruns = createGoLiveService({ scope: database.forGym, clock: local, smtpConfigured, restoreCheck, restoreCheckLease: lease });
    const context = { gymId, actor: { kind: 'user' as const, userId } }, { revision } = await reruns.checklist(gymId);
    await expect(reruns.rerunReconciliation(context, { revision, restoreId })).rejects.toMatchObject({ code: 'unavailable' });
    await expect(reruns.rerunReconciliation(context, { revision, restoreId })).rejects.toMatchObject({ code: 'unavailable' });
    expect(restoreCheck).toHaveBeenCalledTimes(2);
    // Audit history does not hold a lease after the worker exits, even when its start/result is missing.
    await start(gymId, restoreId, local.now());
    await expect(reruns.rerunReconciliation(context, { revision, restoreId })).rejects.toMatchObject({ code: 'unavailable' });
    expect(restoreCheck).toHaveBeenCalledTimes(3);
  });
  it('answers an overlapping rerun with 409 and the field code', async () => {
    const { gymId, restoreId } = await restoredGym();
    const app = server('owner', gymId), { revision } = await service.checklist(gymId);
    const response = await lease(gymId, async () => app.request('/api/settings/go-live/reconciliation', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, restoreId }) }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'conflict', details: { restoreId: ['check_running'] } } });
  });
});
