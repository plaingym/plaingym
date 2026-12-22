// SPDX-License-Identifier: AGPL-3.0-only
import { z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { forGym } from '@plaingym/db';
import { AppError, canStaff, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { route, type JobRegistration } from '../../core/registry.js';
import { logError, logInfo } from '../../core/log.js';
import { readJsonBody } from '../../core/errors.js';
import type { RequestContext } from '../../core/context.js';
import { createMembersService, releaseErasedCheckoutJob, removeErasedLoginsJob, type MembersService } from './members.js';
import type { StaffNotesReader } from './staff-notes.js';
import { createMemberPhotoService, type MemberUploads } from './photos.js';
import type { HouseholdPinSecret } from './pin.js';
import { caughtUpFirst, deferIfCutShort, type EnsureCaughtUp } from '../../core/audit-catchup.js';
import { JobDeferred, type JobRecovery, type Jobs } from '../../infra/jobs/index.js';
import { ensureCaughtUp } from '../../core/ensure-caught-up.js';
import { promoteWaitlist, type PromotionNoticeOptions } from '../bookings/bookings.js';
import { PaymentMethodCustomerDeleted, PaymentObjectUntagged, type DetachOptions } from '../../infra/payments/index.js';
import { releaseFiles } from '../../infra/storage/release.js';
import { clearBillingEmailJob, clearErasedBillingEmail, type ClearBillingEmail, queueEarlierRedactions, redactCustomerJob, redactEarlierJob, releaseErasedFiles, releaseErasedFilesJob, type RedactionRun } from './erasure-redaction.js';
import { createErasedLoginCleanup, removeLoginsPayload, type ErasedLoginCleanup } from '../../infra/auth/erased-login-cleanup.js';
import { recordErasureDetach } from '../billing/payments.mutations.js';
import type { PrivateCancellation } from '../privates/cancel.js';
import { cancelForErasedMember } from '../privates/erasure.js';
import { untilStripeConnected } from '../settings/stripe-disconnected.js';

function mutation(context: RequestContext) {
  if (context.principal.kind !== 'staff' || context.principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Resource not found');
  return { gymId: context.gym.gymId, actor: { kind: 'user' as const, userId: context.principal.userId } };
}
/** The signed-in staff user as the staff notes' rule needs them: coaches and front desk can't open the notes about themselves. */
function notesReader(context: RequestContext): StaffNotesReader {
  if (context.principal.kind !== 'staff') throw new AppError('not_found', 'Resource not found');
  return { userId: context.principal.userId, roles: context.principal.roles };
}
function jsonRoute(contract: c.EndpointContract, handler: (context: RequestContext, params: Record<string, string>, query: unknown, body: unknown) => Promise<unknown>) {
  const params = contract.params instanceof z.ZodObject ? contract.params : undefined;
  const query = contract.query instanceof z.ZodObject ? contract.query : undefined;
  return route({ ...contract, middleware: bodyLimit({ maxSize: 720_000, onError: () => { throw new AppError('invalid_request', 'Request too large'); } }), request: {
    ...(params ? { params } : {}), ...(query ? { query } : {}),
    ...(contract.body ? { body: { required: true, content: { 'application/json': { schema: contract.body } } } } : {}),
  }, responses: { 200: { description: 'Member management response', content: { 'application/json': { schema: contract.response } } } } }, async (ctx) => {
    const context = ctx.get('context'); mutation(context);
    const body = contract.body ? await readJsonBody(ctx.req) : undefined;
    const result = await handler(context, ctx.req.param(), ctx.req.query(), body);
    ctx.header('Cache-Control', 'no-store');
    return ctx.json(contract.response.parse(result) as { data: unknown }, 200);
  });
}

type ErasureOptions = { clock?: Clock; scope?: typeof forGym; detachCard?: (gymId: string, processorId: string, options?: DetachOptions) => Promise<void>;
  /** AUTH_SECRET; the payments helper derives a separate HMAC key. Never queued. */
  billingEmailSecret?: string;
  /** Revokes the erased member's invitations and removes the logins nothing else uses, on the authentication connection by default. */
  removeLogins?: ErasedLoginCleanup;
  /**
   * Payments.redactCustomer for the gym (through `guardRedaction`): the erased household's provider customer keeps no name
   * or email. The redaction job passes the erasure and marker a daily check job names, so a linked skip settles that job's marker;
   * the erase route says its attempt is the immediate one, which leaves the redaction to the job to record.
   */
  redactCustomer?: (gymId: string, customerId: string, job?: RedactionRun) => Promise<void>;
  /** Expires the Checkout an erased household's held invoice still stores (the payment service's `releaseStoredCheckout`, as the system). */
  releaseCheckout?: (gymId: string, invoiceId: string, sessionId: string) => Promise<unknown>;
  /** Gym-scoped Payments.clearCustomerEmail; the job checks the local household link before calling it. */
  clearBillingEmail?: ClearBillingEmail;
  /** Cancels the erased member's upcoming private lessons; the runtime's private lesson cancellation by default. */
  privateCancellation?: Pick<PrivateCancellation, 'cancel'>;
  /** Erasure commits its cleanup jobs with it: without a queue the erasure route refuses (`unavailable`) before erasing. */
  jobs?: Pick<Jobs, 'enqueue'> & Partial<JobRecovery> };
export { redactCustomerJob, releaseErasedFilesJob };
/**
 * `erasure`: the erasure a daily check job's key (`redact-earlier:<erasure>`) names; `marker`: that job's
 * `redaction_queued` marker. Both are absent on the erasure's own job, and `marker` on a daily check job queued before
 * payloads named it.
 */
const redactPayload = z.object({ customerId: z.string().regex(/^cus_[A-Za-z0-9_]+$/), erasure: c.idSchema.optional(), marker: c.idSchema.optional() });
/** `erasedAt` is absent on a job queued before payloads carried it: that job only has its attempts. */
const releaseCheckoutPayload = z.object({ invoiceId: c.idSchema, sessionId: z.string().min(1), erasedAt: c.instantSchema.optional() });
/** A Checkout session is payable for a day at most, so a failed release waits this long after the erasure before it uses attempts. */
const releaseCheckoutWindowMs = 24 * 60 * 60_000;
/** StripePayments' refusal for a customer or method with no gym tag (a deleted customer is not untagged): a people CSV linked it untagged, and the detach job adopts it. */
const untaggedRefusal = (error: unknown) =>
  [error, (error as { cause?: unknown } | null)?.cause].some(value => value instanceof PaymentObjectUntagged);
type Composition = ErasureOptions & { service: MembersService; photos: ReturnType<typeof createMemberPhotoService> | undefined; uploadsFor?: MemberUploads };
let configured: Composition | undefined;
/** Runtime supplies the gym key for household PINs, file storage for photos and the job queue for erasure before serving requests. */
export function configureMembers(options: ErasureOptions & PromotionNoticeOptions & { pinSecret: HouseholdPinSecret; uploadsFor: MemberUploads; jobs: Pick<Jobs, 'enqueue'>; clock?: Clock }) {
  const service = createMembersService({ pinSecret: options.pinSecret, ...(options.billingEmailSecret ? { billingEmailSecret: options.billingEmailSecret } : {}),
    ...(options.clock ? { clock: options.clock } : {}), promotionNotices: options.promotionNotices });
  configured = { ...options, service, photos: createMemberPhotoService(service, options.uploadsFor) };
}
/**
 * The erasure's retries: redaction of an erased household's provider customer (the payload carries the ID the erasure
 * cleared), the release of the erased member's files (the payload carries their keys), and the removal of their pending
 * invitations and of the logins nothing uses any more (the payload carries the logins' IDs; it queues itself again while the
 * cleanup names logins to look at later). Card detaches use the billing
 * area's `billing.payments.detach` job. A held invoice's stored Checkout is expired through the payment service; a
 * failed expiry is tried again at least hourly for a day after the erasure. While Stripe is disconnected, the jobs that
 * write to the customer wait for a key.
 */
export function createErasureJobs(supplied?: Pick<ErasureOptions, 'redactCustomer' | 'clearBillingEmail' | 'billingEmailSecret' | 'jobs' | 'releaseCheckout' | 'removeLogins'> & { scope?: typeof forGym; uploadsFor?: MemberUploads },
  caughtUp: EnsureCaughtUp = gymId => ensureCaughtUp(gymId, supplied?.scope)): readonly JobRegistration[] {
  return [...caughtUpFirst([{ id: redactCustomerJob, async handler(payload, ctx) {
    const { customerId, erasure, marker } = redactPayload.parse(payload);
    const redact = (supplied ?? configured)?.redactCustomer;
    if (!redact) throw new Error('Customer redaction is not configured');
    await untilStripeConnected(supplied?.scope ?? forGym, ctx.gymId, () => redact(ctx.gymId, customerId, { erasure, marker }));
  } },
  { id: clearBillingEmailJob, async handler(payload, ctx) {
    const { clearBillingEmail: clear, billingEmailSecret: secret, jobs } = (supplied ?? configured) ?? {};
    if (!clear) throw new Error('Billing email erasure is not configured');
    const scope = supplied?.scope ?? forGym;
    await untilStripeConnected(scope, ctx.gymId, () => clearErasedBillingEmail(payload, ctx.gymId, clear,
      { secret: secret ?? '', clock: ctx.clock, timezone: ctx.timezone, jobs, scope }));
  } }], caughtUp),
  { id: releaseErasedFilesJob, async handler(payload, ctx) {
    const uploadsFor = (supplied ?? configured)?.uploadsFor;
    if (!uploadsFor) throw new Error('Erased file release is not configured');
    await releaseErasedFiles(payload, ctx.gymId, uploadsFor);
  } },
  { id: removeErasedLoginsJob, async handler(payload, ctx) {
    const erased = removeLoginsPayload.parse(payload), { removeLogins, jobs } = (supplied ?? configured) ?? {};
    const next = await (removeLogins ?? createErasedLoginCleanup())({ ...erased, gymId: ctx.gymId, erasedAt: new Date(erased.erasedAt) }, ctx.clock);
    if (!next) return;
    if (!jobs) throw new Error('The next login cleanup has no queue');
    // One follow-up per run: a retry of this job finds the one it queued before.
    await jobs.enqueue(removeErasedLoginsJob, { ...erased, userIds: next.userIds }, { gymId: ctx.gymId, timezone: ctx.timezone, maxAttempts: 12,
      idempotencyKey: `remove-logins-after:${ctx.jobId}`, ...(next.runAt ? { runAt: next.runAt } : {}) });
  } },
  { id: releaseErasedCheckoutJob, async handler(payload, ctx) {
    const { invoiceId, sessionId, erasedAt } = releaseCheckoutPayload.parse(payload);
    const release = (supplied ?? configured)?.releaseCheckout;
    if (!release) throw new Error('Checkout release is not configured');
    try { await release(ctx.gymId, invoiceId, sessionId); }
    catch (error) {
      if (!erasedAt || ctx.clock.now().getTime() - Date.parse(erasedAt) >= releaseCheckoutWindowMs) throw error;
      // A deferred job records no failure of its own, so log the error to keep a lasting one visible.
      logError('members.erasure.release_checkout_deferred', { gymId: ctx.gymId, invoiceId }, error);
      throw new JobDeferred('The erased household\'s Checkout is not released yet', { cause: error });
    }
  } },
  // Customers erased before the redaction covered every field are queued once each (a marker audit keeps a rerun quiet), then
  // the same check keeps every later erasure's redaction from being lost with an exhausted job. It needs no start-up wiring.
  { id: redactEarlierJob, cron: '29 4 * * *', async handler(_payload, ctx) {
    deferIfCutShort(await caughtUp(ctx.gymId));
    const jobs = (supplied ?? configured)?.jobs;
    if (!jobs) throw new Error('Customer redaction is not configured');
    await queueEarlierRedactions({ gymId: ctx.gymId, timezone: ctx.timezone, jobs, clock: ctx.clock, ...(supplied?.scope ? { scope: supplied.scope } : {}) });
  } }];
}
/** Tests pass a service; otherwise routes use the runtime composition, and without one, photos and
 * nonempty PINs fail closed. */
export function createMembersRoutes(service?: MembersService, uploadsFor?: MemberUploads, erasure: ErasureOptions = {}) {
  const fixed: Composition | undefined = service ? { ...erasure, service, ...(uploadsFor ? { uploadsFor } : {}), photos: uploadsFor ? createMemberPhotoService(service, uploadsFor) : undefined } : undefined;
  const fallback: Composition = { service: createMembersService(), photos: undefined };
  const current = () => fixed ?? configured ?? fallback;
  async function promoteFreedPlaces(gymId: string, memberId: string, sessionIds: string[], event: string, clock?: Clock) {
    for (const sessionId of sessionIds) {
      try { await promoteWaitlist(gymId, sessionId, clock ? { clock } : {}); }
      catch (error) { logError(event, { gymId, memberId, sessionId }, error); }
    }
  }
  const contracts = c.membersContracts;
  return [
    jsonRoute(contracts.changeMemberSmsConsent, async (ctx, p, _q, b) => ({ data: await current().service.changeMemberSmsConsent(mutation(ctx), p.memberId!, c.changeSmsConsentRequestSchema.parse(b)) })),
    jsonRoute(contracts.changeHouseholdSmsConsent, async (ctx, p, _q, b) => ({ data: await current().service.changeHouseholdSmsConsent(mutation(ctx), p.householdId!, c.changeHouseholdSmsConsentRequestSchema.parse(b)) })),
    jsonRoute(contracts.listMembers, async (ctx, _p, q) => current().service.listMembers(ctx.gym.gymId, c.memberListQuerySchema.parse(q))),
    jsonRoute(contracts.getMember, async (ctx, p) => ({ data: await current().service.getMember(ctx.gym.gymId, p.memberId!) })),
    jsonRoute(contracts.createMember, async (ctx, _p, _q, b) => ({ data: await current().service.createMember(mutation(ctx), c.createMemberRequestSchema.parse(b)) })),
    jsonRoute(contracts.updateMember, async (ctx, p, _q, b) => {
      const input = c.updateMemberRequestSchema.parse(b), { service, photos } = current();
      return { data: photos ? await photos.update(mutation(ctx), p.memberId!, input) : await service.updateMember(mutation(ctx), p.memberId!, input) };
    }),
    jsonRoute(contracts.clearAnnouncementOptOut, async (ctx, p, _q, b) => ({ data: await current().service.clearAnnouncementOptOut(mutation(ctx), p.memberId!, c.clearAnnouncementOptOutRequestSchema.parse(b)) })),
    jsonRoute(contracts.anonymizeMember, async (ctx, p, _q, b) => {
      const { revision } = c.anonymizeMemberRequestSchema.parse(b), { service, uploadsFor, detachCard, redactCustomer, jobs, clock, scope, privateCancellation } = current();
      // The erasure commits its cleanup jobs with it, so it never runs without a queue.
      if (!jobs) throw new AppError('unavailable', 'Erasure is not configured');
      const gymId = ctx.gym.gymId, memberId = p.memberId!, erasing = mutation(ctx);
      const { member, householdId, files, revokedCards, freedSessionIds, erasedCustomerId } = await service.eraseMember(erasing, memberId, { revision },
        { jobs, timezone: ctx.gym.timezone });
      // The erasure and its cleanup jobs have committed. The login job runs on its own; each immediate attempt below is a head
      // start on another: a failure is logged with identifiers only, a missing callback leaves the work to the job, and the request succeeds.
      await Promise.all([
        ...(detachCard ? revokedCards : []).map(async card => {
          try { await detachCard!(gymId, card.processorId, { redactBillingDetails: true }); }
          catch (error) {
            // A card whose own customer was deleted at Stripe can't be charged any more: it counts as detached, as in its job.
            if (!(error instanceof PaymentMethodCustomerDeleted)) {
              if (untaggedRefusal(error)) logInfo('members.erasure.detach_deferred', { gymId, memberId, paymentMethodId: card.id });
              else logError('members.erasure.detach_failed', { gymId, memberId, paymentMethodId: card.id }, error);
              return;
            }
          }
          try { await recordErasureDetach(gymId, { id: card.id, householdId }, clock, scope); }
          catch (error) { logError('members.erasure.detach_record_failed', { gymId, memberId, paymentMethodId: card.id }, error); }
        }),
        ...(redactCustomer && erasedCustomerId ? [erasedCustomerId] : []).map(async customerId => {
          try { await redactCustomer!(gymId, customerId, { immediate: true }); }
          catch (error) { logError('members.erasure.redact_failed', { gymId, memberId }, error); }
        }),
        ...(uploadsFor ? [releaseFiles(gymId, files, uploadsFor, 'members.erasure.release_failed')] : []),
      ]);
      // Waitlist promotion comes last, and one session's failure neither stops the others nor fails the committed erasure.
      await promoteFreedPlaces(gymId, memberId, freedSessionIds, 'members.erasure.promotion_failed', clock);
      // Then the member's upcoming private lessons are cancelled as the gym's: each failure is logged and the erasure stands.
      await cancelForErasedMember(gymId, memberId, { userId: erasing.actor.userId, cancellation: privateCancellation, scope, clock });
      return { data: member };
    }),
    jsonRoute(contracts.deleteMember, async (ctx, p, _q, b) => {
      const { revision } = c.deleteMemberRecordRequestSchema.parse(b), { service, uploadsFor, jobs, clock } = current();
      // The release of the deleted images and the removal of unused logins commit with the delete, so it never runs without a queue.
      if (!jobs) throw new AppError('unavailable', 'Member deletion is not configured');
      const gymId = ctx.gym.gymId, memberId = p.memberId!;
      const { files, freedSessionIds } = await service.deleteMember(mutation(ctx), memberId, revision, { jobs, timezone: ctx.gym.timezone });
      // After commit: the file release is a head start on its job, and the freed places go to the waitlist.
      if (uploadsFor) await releaseFiles(gymId, files, uploadsFor, 'members.delete.release_failed');
      await promoteFreedPlaces(gymId, memberId, freedSessionIds, 'members.delete.promotion_failed', clock);
      return { data: null };
    }),
    jsonRoute(contracts.getMedicalNotes, async (ctx, p) => ({ data: await current().service.getMedicalNotes(ctx.gym.gymId, p.memberId!) })),
    jsonRoute(contracts.updateMedicalNotes, async (ctx, p, _q, b) => ({ data: await current().service.updateMedicalNotes(mutation(ctx), p.memberId!, c.updateMemberMedicalNotesRequestSchema.parse(b)) })),
    jsonRoute(contracts.getStaffNotes, async (ctx, p) => ({ data: await current().service.getStaffNotes(ctx.gym.gymId, p.memberId!, notesReader(ctx)) })),
    jsonRoute(contracts.updateStaffNotes, async (ctx, p, _q, b) => ({ data: await current().service.updateStaffNotes(mutation(ctx), p.memberId!,
      c.updateMemberStaffNotesRequestSchema.parse(b), notesReader(ctx)) })),
    jsonRoute(contracts.listHouseholds, async (ctx, _p, q) => current().service.listHouseholds(ctx.gym.gymId, c.householdListQuerySchema.parse(q))),
    jsonRoute(contracts.getHousehold, async (ctx, p) => ({ data: await current().service.getHousehold(ctx.gym.gymId, p.householdId!) })),
    jsonRoute(contracts.createHousehold, async (ctx, _p, _q, b) => ({ data: await current().service.createHousehold(mutation(ctx), c.createHouseholdRequestSchema.parse(b),
      ctx.principal.kind === 'staff' && canStaff(ctx.principal.roles, 'plans.manage')) })),
    jsonRoute(contracts.updateHousehold, async (ctx, p, _q, b) => ({ data: await current().service.updateHousehold(mutation(ctx), p.householdId!, c.updateHouseholdRequestSchema.parse(b)) })),
    jsonRoute(contracts.deleteHousehold, async (ctx, p, _q, b) => { await current().service.deleteHousehold(mutation(ctx), p.householdId!, c.deleteMemberRecordRequestSchema.parse(b).revision); return { data: null }; }),
    jsonRoute(contracts.getHouseholdBilling, async (ctx, p) => ({ data: await current().service.getHouseholdBilling(ctx.gym.gymId, p.householdId!) })),
    jsonRoute(contracts.updateHouseholdBilling, async (ctx, p, _q, b) => ({ data: await current().service.updateHouseholdBilling(mutation(ctx), p.householdId!, c.updateHouseholdBillingSettingsRequestSchema.parse(b),
      ctx.principal.kind === 'staff' && canStaff(ctx.principal.roles, 'plans.manage')) })),
    jsonRoute(contracts.setHouseholdPin, async (ctx, p, _q, b) => current().service.setHouseholdPin(mutation(ctx), p.householdId!, c.setHouseholdPinRequestSchema.parse(b))),
    jsonRoute(contracts.getHouseholdPinLock, async (ctx, p) => current().service.getHouseholdPinLock(ctx.gym.gymId, p.householdId!)),
    jsonRoute(contracts.clearHouseholdPinLock, async (ctx, p, _q, b) => current().service.clearHouseholdPinLock(mutation(ctx), p.householdId!, c.clearHouseholdPinLockRequestSchema.parse(b))),
    jsonRoute(contracts.listTags, async (ctx, _p, q) => current().service.listTags(ctx.gym.gymId, c.paginationSchema.parse(q))),
    jsonRoute(contracts.createTag, async (ctx, _p, _q, b) => ({ data: await current().service.createTag(mutation(ctx), c.createMemberTagRequestSchema.parse(b)) })),
    jsonRoute(contracts.updateTag, async (ctx, p, _q, b) => ({ data: await current().service.updateTag(mutation(ctx), p.tagId!, c.updateMemberTagRequestSchema.parse(b)) })),
    jsonRoute(contracts.deleteTag, async (ctx, p, _q, b) => { await current().service.deleteTag(mutation(ctx), p.tagId!, c.deleteMemberRecordRequestSchema.parse(b).revision); return { data: null }; }),
    jsonRoute(contracts.addTag, async (ctx, p, _q, b) => ({ data: await current().service.addTag(mutation(ctx), p.memberId!, c.addMemberTagRequestSchema.parse(b)) })),
    jsonRoute(contracts.removeTag, async (ctx, p) => { await current().service.removeTag(mutation(ctx), p.memberId!, p.tagId!); return { data: null }; }),
    jsonRoute(contracts.listMemberTags, async (ctx, p) => ({ data: await current().service.listMemberTags(ctx.gym.gymId, p.memberId!) })),
    jsonRoute(contracts.uploadPhoto, async (ctx, p, _q, b) => {
      const input = c.uploadMemberPhotoRequestSchema.parse(b);
      const photos = current().photos;
      if (!photos) throw new AppError('unavailable', 'Photo storage is not configured');
      return { data: await photos.upload(mutation(ctx), p.memberId!, input.revision, Buffer.from(input.base64, 'base64'), input.contentType) };
    }),
    // Endpoint contracts describe JSON responses, so the binary photo read is declared here.
    route({ method: 'get', path: '/api/members/{memberId}/photo', permission: contracts.getMember.permission,
      request: { params: c.memberParamsSchema }, responses: { 200: { description: 'Member photo', content: { 'image/jpeg': { schema: z.string().openapi({ format: 'binary' }) } } } },
    }, async (ctx) => {
      const context = ctx.get('context'); mutation(context);
      const photos = current().photos;
      if (!photos) throw new AppError('unavailable', 'Photo storage is not configured');
      const result = await photos.read(context.gym.gymId, ctx.req.valid('param').memberId);
      return new Response(result.stream, { headers: { 'Content-Type': result.contentType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    }),
  ];
}
export const routes = createMembersRoutes();
