// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { forGym, forHousehold, HouseholdAccessError, householdUsers, households, members, signedLinks, staffRoles, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, canStaff, type Clock, type StaffRole } from '@plaingym/shared';
import { createContextTranslator, currentLanguage, withLocale, type Locale } from '../../core/language.js';
import { portalClaimCompletionRequestSchema, portalClaimRequestSchema, portalInvitationRequestSchema, portalOnboardingClaimRequestSchema, portalPendingInvitationSchema, type PortalInvitationRequest } from '@plaingym/shared/contracts';
import type { z } from 'zod';
import { createAccountService, existingAccountRefusal } from '../../infra/auth/accounts.js';
import { assertLoginKept } from '../../infra/auth/erased-login.js';
import type { PasswordNoticeQueue } from '../../infra/auth/password-notices.js';
import { createPortalClaimCodes, createPortalInvitationStore, type PortalInvitationBinding, type PortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { passwordLogin, type AuthConfig } from '../../infra/auth/config.js';
import { createEmailDeliveries, createKeyedCommandDigest, normalizeAddress, portalInvitationKeyPrefix, type Email, type EmailReservation } from '../../infra/email/index.js';
import { notFound } from '../../core/interfaces/common.js';
import type { JobRegistration } from '../../core/registry.js';
import type { PostgresJobs } from '../../infra/jobs/postgres.js';
import { assertCanResetPassword } from '../staff/auth.reset.js';
import { assertMayNamePayer, assertPortalLoginTarget } from './household-users.js';
import { readReaderLocale } from './reader-language.js';

const t = createContextTranslator();
/**
 * The invitation's language: that of the member it names, else (when it names none) the choice among the household
 * members whose own address it is (`readReaderLocale`); when none applies, the gym's.
 */
async function inviteeLocale(tx: Transaction, gymId: string, householdId: string, memberId: string | null | undefined, address: string) {
  const people = memberId ? [] : await tx.select({ id: members.id, email: members.email }).from(members)
    .where(and(eq(members.gymId, gymId), eq(members.householdId, householdId), isNull(members.anonymizedAt)));
  const memberIds = memberId ? [memberId] : people.filter(person => person.email && normalizeAddress(person.email) === address).map(person => person.id);
  // A named member's language stays theirs; one sent to the household's billing address follows the household's choice.
  return readReaderLocale(tx, gymId, { memberIds, address: memberId ? undefined : address });
}
/** The invitation email in the current locale: the sender runs it in the invitee's. */
function invitationMessage(to: string, url: string) {
  const text = t('portal/access:invitationEmail') + '\n' + url;
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  return { to, subject: t('portal/access:title'), text, html: '<html lang="' + currentLanguage() + '"><body><p>' + escaped + '</p></body></html>' };
}

type Actor = { gymId: string; userId: string; clock: Clock; timezone?: string };
/** Sends a login link whose callback returns to the portal claim page with this claim code. */
export type PortalLoginLinkSender = (input: { gymId: string; email: string; claim: string }) => Promise<void>;
export interface PortalInvitationOptions {
  config: AuthConfig;
  smtpConfigured(gymId: string): Promise<boolean>;
  mailer(gymId: string): Email | null | Promise<Email | null>;
  /** Passwordless claims and invitations prove the address through this login link before any household link exists. */
  loginLink: PortalLoginLinkSender;
  database?: Parameters<typeof createAccountService>[1];
  householdScope?: typeof forHousehold;
  scope?: typeof forGym;
  /** Tells an address that an accepted invitation or a staff reset added a password to its already verified login. */
  passwordNotices?: PasswordNoticeQueue;
}
/** A claim code outlives the login link it rides on, but never the onboarding link or invitation it names. */
const claimLifetime = 60 * 60 * 1000;
async function isStaff(tx: Transaction, userId: string): Promise<boolean> {
  return Boolean((await tx.select({ id: staffRoles.id }).from(staffRoles).where(eq(staffRoles.userId, userId)).limit(1))[0]);
}
async function refuseStaff(tx: Transaction, userId: string, reason?: 'staff_account') {
  if (await isStaff(tx, userId)) throw new AppError('forbidden', 'Protected account', reason ? { reason: [reason] } : undefined);
}
/** Creates the household login an invitation or onboarding claim grants, once its address is proven. */
async function grant(tx: Transaction, gymId: string, binding: PortalInvitationBinding, clock: Clock) {
  // The login was found by address before this transaction; an erasure's cleanup may have removed it since.
  await assertLoginKept(tx, binding.userId);
  const [created] = await tx.insert(householdUsers).values({ gymId, householdId: binding.householdId, userId: binding.userId, scope: binding.scope, memberId: binding.memberId, createdAt: clock.now() }).onConflictDoNothing().returning();
  const login = created ?? (await tx.select().from(householdUsers).where(and(eq(householdUsers.householdId, binding.householdId), eq(householdUsers.userId, binding.userId))).for('update'))[0];
  // An existing link with another role, or a member already linked to another login, is a conflict. A payer login made meanwhile,
  // through the onboarding link say, stays as staff left it, naming nobody or whoever they said: they choose on the login.
  if (!login || login.scope !== binding.scope || binding.scope === 'member' && login.memberId !== binding.memberId) throw new AppError('conflict', 'Portal login already linked');
  return login;
}
/** Accepts an invitation. The audit says so when the login doesn't name the invitation's member. */
async function grantInvited(tx: Transaction, gymId: string, binding: PortalInvitationBinding, clock: Clock) {
  const login = await grant(tx, gymId, binding, clock);
  await writeAudit(tx, { gymId, actorKind: 'user', actorUserId: binding.userId, action: 'household_user.claimed', targetType: 'household_user', targetId: login.id,
    ...(binding.memberId && login.memberId !== binding.memberId ? { after: { memberId: login.memberId, invitedMemberId: binding.memberId } } : {}), occurredAt: clock.now() });
}
async function lockOnboardingLink(tx: Transaction, linkId: string, clock: Clock) {
  const [link] = await tx.select().from(signedLinks).where(eq(signedLinks.id, linkId)).for('update');
  if (!link || link.purpose !== 'onboarding' || link.usedAt || link.revokedAt || link.expiresAt <= clock.now()) notFound();
  return link;
}
export function createPortalInvitationService(options: PortalInvitationOptions) {
  const accounts = createAccountService(options.config, options.database, options.passwordNotices);
  const store = createPortalInvitationStore(options.database, options.passwordNotices);
  const codes = createPortalClaimCodes(options.config.secret), scope = options.scope ?? forGym;
  const deliveries = createEmailDeliveries({ scope });
  // The request names the invitee's address, so its digest is keyed: the table and its backups can't confirm an address.
  const commandDigest = createKeyedCommandDigest(options.config.secret);
  const householdScope = options.householdScope ?? forHousehold;
  const passwordRequired = async (gymId: string) => options.config.tenancy === 'single' && passwordLogin(options.config, await options.smtpConfigured(gymId));
  return {
    passwordRequired,
    async resetPassword(actor: Actor, householdId: string, householdUserId: string, newPassword: string) {
      if (!await passwordRequired(actor.gymId)) throw new AppError('forbidden', 'Password login is disabled');
      const where = and(eq(householdUsers.id, householdUserId), eq(householdUsers.householdId, householdId));
      const [login] = await scope(actor.gymId, tx => tx.select().from(householdUsers).where(where));
      if (!login) notFound();
      await accounts.resetPassword({ gymId: actor.gymId, userId: login.userId, actorUserId: actor.userId, newPassword, clock: actor.clock,
        authorize: async tx => {
          if (!(await tx.select().from(householdUsers).where(and(where, eq(householdUsers.userId, login.userId))).for('update'))[0]) notFound();
          await assertCanResetPassword(tx, { gymId: actor.gymId, actorUserId: actor.userId, targetUserId: login.userId });
        } });
      return { data: null };
    },
    /** Issues a token for a household login that is created only on acceptance, so an invitation grants nothing by itself. */
    async invite(actor: Actor, householdId: string, raw: PortalInvitationRequest, origin: string) {
      const input = portalInvitationRequestSchema.parse(raw);
      const mailer = input.delivery === 'email' ? await options.mailer(actor.gymId) : null;
      if (input.delivery === 'email' && !mailer) throw new AppError('unavailable', 'Email delivery is not configured');
      const url = new URL('/portal/claim', origin);
      if (!['http:', 'https:'].includes(url.protocol)) throw new AppError('invalid_request', 'Invalid gym origin');
      const assertManager = async (tx: Transaction) => {
        const roles = await tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, actor.userId));
        if (!canStaff(roles.map(row => row.role as StaffRole), 'portal_access.manage')) notFound();
      };
      const address = normalizeAddress(input.email);
      // The generation is the attempt: a retry finds the first attempt, and a deliberate resend has a new generation.
      const command = input.delivery === 'email' ? { key: `${portalInvitationKeyPrefix}${householdId.toLowerCase()}:${input.sendGeneration.toLowerCase()}`,
        digest: commandDigest([address, input.scope, input.memberId?.toLowerCase() ?? null]) } : null;
      if (command) {
        // Before anything below can refuse an accepted invitation, provision its user again or replace its emailed link.
        const replayed = await scope(actor.gymId, async tx => {
          await assertManager(tx);
          return deliveries.replay(tx, actor.gymId, command.key, command.digest);
        });
        if (replayed) return { data: { delivery: 'email' as const, invitation: portalPendingInvitationSchema.parse(replayed.result), ...(replayed.outcome ? { outcome: replayed.outcome } : {}) } };
      }
      let result: { token: string; invitation: z.infer<typeof portalPendingInvitationSchema>; reservation: EmailReservation | null; locale: Locale } | undefined;
      await accounts.provisionUser(actor.gymId, input.email, input.email, actor.clock, async (tx, userId) => {
        await assertManager(tx);
        const reservation = command && await deliveries.reserve(tx, actor.gymId, command.key, command.digest);
        await refuseStaff(tx, userId, 'staff_account');
        await assertPortalLoginTarget(tx, householdId, input.memberId ?? null, input.scope, actor.clock, actor.timezone, { includeRefusalReason: true });
        if (input.scope === 'payer' && input.memberId) await assertMayNamePayer(tx, actor.userId);
        if ((await tx.select({ id: householdUsers.id }).from(householdUsers).where(and(eq(householdUsers.householdId, householdId), eq(householdUsers.userId, userId))))[0])
          throw new AppError('conflict', 'Portal login already linked', { reason: ['already_linked_household'] });
        if (input.memberId && (await tx.select({ id: householdUsers.id }).from(householdUsers).where(eq(householdUsers.memberId, input.memberId)))[0])
          throw new AppError('conflict', 'Portal login already linked', { reason: ['member_has_login'] });
        const binding = { userId, householdId, scope: input.scope, memberId: input.memberId ?? null };
        const issued = await store.issue(tx, actor.gymId, binding, actor.clock, { replacePayer: true });
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'household_user.invited', targetType: 'household', targetId: householdId,
          after: { userId, scope: binding.scope, memberId: binding.memberId }, occurredAt: actor.clock.now() });
        const invitation = { userId, scope: binding.scope, memberId: binding.memberId, expiresAt: issued.expiresAt.toISOString() };
        if (reservation) await deliveries.remember(tx, reservation, invitation);
        const locale = await inviteeLocale(tx, actor.gymId, householdId, input.memberId, address);
        result = { token: issued.token, invitation, reservation, locale };
      });
      if (!result) throw new AppError('internal', 'Invitation creation failed');
      url.hash = result.token;
      const { invitation, locale } = result;
      if (input.delivery === 'print') return { data: { delivery: 'print' as const, invitation, invitationUrl: url.toString() } };
      const sent = await deliveries.attempt(result.reservation!, mailer!, () => withLocale(locale, () => invitationMessage(address, url.toString())));
      if (sent.status !== 'sent') throw new AppError('unavailable', 'Invitation was not delivered');
      return { data: { delivery: 'email' as const, invitation } };
    },
    /** The household's invitations that haven't expired or been accepted; the invitee's address is shown to staff only. */
    async outstanding(actor: Actor, householdId: string) {
      if (!(await scope(actor.gymId, tx => tx.select({ id: households.id }).from(households).where(eq(households.id, householdId))))[0]) notFound();
      const rows = await store.outstanding(actor.gymId, householdId, actor.clock);
      const ids = rows.flatMap(row => row.binding.memberId ? [row.binding.memberId] : []);
      const people = ids.length ? await scope(actor.gymId, tx => tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName })
        .from(members).where(and(inArray(members.id, ids), eq(members.householdId, householdId), isNull(members.anonymizedAt)))) : [];
      const names = new Map(people.map(member => [member.id, `${member.firstName} ${member.lastName}`]));
      return { data: rows.map(row => {
        const person = row.binding.memberId ? names.get(row.binding.memberId) : undefined;
        return { id: row.id, scope: row.binding.scope, memberId: row.binding.memberId, memberName: person ?? null,
          email: row.email, expiresAt: row.expiresAt.toISOString() };
      }) };
    },
    /** Withdraws an invitation before it expires. Accepting it afterwards fails, whether the invitee holds the link or a claim code.
     * Like `invite`, it checks the actor's role again in its own transaction. */
    async revokeInvitation(actor: Actor, householdId: string, invitationId: string) {
      await store.revoke({ gymId: actor.gymId, householdId, invitationId, clock: actor.clock }, async (tx, binding) => {
        const roles = await tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, actor.userId));
        if (!canStaff(roles.map(row => row.role as StaffRole), 'portal_access.manage')) notFound();
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'household_user.invitation_revoked', targetType: 'household', targetId: householdId,
          before: { userId: binding.userId, scope: binding.scope, memberId: binding.memberId }, occurredAt: actor.clock.now() });
      });
      return { data: null };
    },
    /** Password mode: the password proves the account and the login is created at once.
     * Passwordless: email or print alike, a login link goes to the invited address and the login is created on its callback. */
    async accept(gymId: string, raw: unknown, clock: Clock, timezone = 'UTC') {
      const input = portalClaimRequestSchema.parse(raw), passwordMode = await passwordRequired(gymId);
      const consume = async (tx: Transaction, binding: PortalInvitationBinding) => {
        await refuseStaff(tx, binding.userId);
        await assertPortalLoginTarget(tx, binding.householdId, binding.memberId, binding.scope, clock, timezone);
        await grantInvited(tx, gymId, binding, clock);
      };
      if (passwordMode) {
        await store.accept({ gymId, token: input.token, password: input.password, passwordMode, clock }, consume);
        return { data: { status: 'claimed' as const } };
      }
      if (input.password !== undefined) throw new AppError('forbidden', 'Password login is disabled');
      const sender = options.loginLink, invitation = await store.inspect(gymId, input.token, clock);
      // Refuse protected accounts before sending anything; completion checks again.
      await scope(gymId, tx => refuseStaff(tx, invitation.binding.userId));
      const expiresAt = new Date(Math.min(invitation.expiresAt.getTime(), clock.now().getTime() + claimLifetime));
      await sender({ gymId, email: invitation.email, claim: codes.seal({ kind: 'invitation', gymId, userId: invitation.binding.userId, invitationId: invitation.invitationId, expiresAt }) });
      return { data: { status: 'email_sent' as const } };
    },
    /** A verified onboarding bearer grants this household only; no caller supplies a household ID. */
    async claimOnboarding(gymId: string, linkId: string, raw: unknown, clock: Clock) {
      const input = portalOnboardingClaimRequestSchema.parse(raw);
      try { await householdScope({ kind: 'signed_link', gymId, linkId, now: clock.now() }, queries => queries.members()); }
      catch (error) { if (error instanceof HouseholdAccessError && error.code === 'household_access_denied') notFound(); throw error; }
      const passwordMode = await passwordRequired(gymId);
      if (passwordMode && !input.password) throw new AppError('invalid_request', 'Password required');
      if (!passwordMode && input.password !== undefined) throw new AppError('forbidden', 'Password login is disabled');
      if (passwordMode) {
        // The account's password proves it: a new account sets one, an existing one must match. A staff account gets the
        // same refusal as a wrong password, so the claim never tells the two apart.
        await accounts.createPasswordUser(gymId, input.email, input.email, input.password!, clock, async (tx, userId) => {
          if (await isStaff(tx, userId)) throw existingAccountRefusal();
          const link = await lockOnboardingLink(tx, linkId, clock);
          await assertPortalLoginTarget(tx, link.householdId, null, 'payer', clock);
          const login = await grant(tx, gymId, { userId, householdId: link.householdId, scope: 'payer', memberId: null }, clock);
          await writeAudit(tx, { gymId, actorKind: 'user', actorUserId: userId, action: 'household_user.onboarding_claimed', targetType: 'household_user', targetId: login.id, occurredAt: clock.now() });
        });
        return { data: { status: 'claimed' as const } };
      }
      // Passwordless: nothing is linked until the address owner signs in through the emailed link.
      const sender = options.loginLink;
      let expiresAt = new Date(clock.now().getTime() + claimLifetime);
      const user = await accounts.provisionUser(gymId, input.email, input.email, clock, async (tx, userId) => {
        await refuseStaff(tx, userId);
        const link = await lockOnboardingLink(tx, linkId, clock);
        await assertPortalLoginTarget(tx, link.householdId, null, 'payer', clock);
        if (link.expiresAt < expiresAt) expiresAt = link.expiresAt;
        // Keeps the identity until the code expires, even if an invitation for the same address is revoked or expires meanwhile.
        await store.holdClaim(tx, gymId, { userId, householdId: link.householdId, linkId }, expiresAt, clock);
      });
      await sender({ gymId, email: input.email.trim().toLowerCase(), claim: codes.seal({ kind: 'onboarding', gymId, userId: user.id, linkId, expiresAt }) });
      return { data: { status: 'email_sent' as const } };
    },
    /** The login link's callback: the signed-in user completes the claim the code names, if it was issued to them. */
    async completeClaim(gymId: string, userId: string, raw: unknown, clock: Clock, timezone = 'UTC') {
      const input = portalClaimCompletionRequestSchema.parse(raw), claim = codes.open(input.claim, clock.now());
      if (!claim || claim.gymId !== gymId || claim.userId !== userId) notFound();
      let householdId: string | undefined;
      if (claim.kind === 'invitation') {
        await store.redeem({ gymId, invitationId: claim.invitationId, userId, clock }, async (tx, binding) => {
          await refuseStaff(tx, userId);
          await assertPortalLoginTarget(tx, binding.householdId, binding.memberId, binding.scope, clock, timezone);
          await grantInvited(tx, gymId, binding, clock);
          householdId = binding.householdId;
        });
      } else {
        await store.completeOnboarding({ gymId, userId, linkId: claim.linkId }, async (tx, settle) => {
          await refuseStaff(tx, userId);
          const link = await lockOnboardingLink(tx, claim.linkId, clock);
          await settle();
          await assertPortalLoginTarget(tx, link.householdId, null, 'payer', clock, timezone);
          const login = await grant(tx, gymId, { userId, householdId: link.householdId, scope: 'payer', memberId: null }, clock);
          await writeAudit(tx, { gymId, actorKind: 'user', actorUserId: userId, action: 'household_user.onboarding_claimed', targetType: 'household_user', targetId: login.id, occurredAt: clock.now() });
          householdId = link.householdId;
        });
      }
      return householdId!;
    },
  };
}
export type PortalInvitationService = ReturnType<typeof createPortalInvitationService>;

export const portalInvitationExpiryJob = 'members.portal-invitations.expire';
/** Each gym's expired portal invitations and onboarding claim holds are deleted hourly, with any invitee identity left holding
 * nothing (no account, link, role, history or other invitation), so it can no longer sign in to a session without access.
 * The hourly email delivery upkeep, which also sweeps expired login links, is registered separately by the runtime (`infra/email/deliveries.ts`). */
export function createPortalInvitationExpiryJobs(store: Pick<PortalInvitationStore, 'expire'> = createPortalInvitationStore()): readonly JobRegistration[] {
  return [{ id: portalInvitationExpiryJob, cron: '53 * * * *', async handler(_payload, context) {
    await store.expire(context.gymId, context.clock);
  } }];
}

export const verificationSweepJob = 'auth.verifications.sweep';
/** The install's other expired verification rows (magic links, staff invitations), which Better Auth no longer cleans up itself,
 * are deleted once an hour for the whole install, not once per gym: an explicit system job, as backups and job retention are. */
export function registerVerificationSweep(queue: Pick<PostgresJobs, 'handleSystem' | 'enqueueSystem'>, clock: Clock,
  store: Pick<PortalInvitationStore, 'sweepExpired'> = createPortalInvitationStore()) {
  queue.handleSystem(verificationSweepJob, async (_payload, context) => { await store.sweepExpired(context.clock); });
  return {
    /** Call once a minute or so. The hour's idempotency key collapses repeated calls and competing processes into one run. */
    async scheduleDue(): Promise<void> {
      const hour = new Date(Math.floor(clock.now().getTime() / 3_600_000) * 3_600_000);
      await queue.enqueueSystem(verificationSweepJob, {}, { timezone: 'UTC', runAt: hour,
        idempotencyKey: 'sweep:' + hour.toISOString(), maxAttempts: 3 });
    },
  };
}
