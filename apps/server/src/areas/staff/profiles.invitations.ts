// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, lt } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- One transaction-scoped advisory lock for the leftover password cleanup.
import { sql } from 'drizzle-orm';
import { forGym, readGymMarker, setGymMarkerOnce, staffRoles, staffProfiles, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { acceptStaffInvitationRequestSchema, staffRoleSchema, type AcceptStaffInvitationRequest, type InviteStaffRequest, type InviteStaffResponse } from '@plaingym/shared/contracts';
import { createAccountService, hasCredential, removeUnprovenPassword } from '../../infra/auth/accounts.js';
import { assertLoginKept } from '../../infra/auth/erased-login.js';
import { createInvitationStore } from '../../infra/auth/invitations.js';
import { tellPasswordAdded, type PasswordAddedSender } from '../../infra/auth/password-added.js';
import { passwordLogin, type AuthConfig } from '../../infra/auth/config.js';
import { commandDigest, createEmailDeliveries, recipientDigest, SmtpEmail, type Email, type EmailReservation } from '../../infra/email/index.js';
import { readGymSettings } from '../settings/settings.js';
import type { SmtpResolver } from '../settings/smtp.js';
import { renderStaffInvitation } from '../../emails/staff/profiles.js';
import { createContextTranslator, withLocale, type Locale } from '../../core/language.js';
import { readStaffLocale } from '../../core/tenancy-locale.js';
import { assertStaffManager, staffAudit, staffRoleRecord, type StaffActor } from './profiles.js';

export interface StaffInvitationOptions {
  readonly config: AuthConfig;
  smtpConfigured(gymId: string): Promise<boolean>;
  /** The gym's sender (its own SMTP, the install fallback, or the demo outbox), or null when it has none. */
  mailer(gymId: string): Email | null | Promise<Email | null>;
  readonly database?: Parameters<typeof createAccountService>[1];
  readonly scope?: typeof forGym;
  /** Tells an address that an accepted invitation added a password to its already verified login (`createPasswordAddedSender`). */
  readonly sendPasswordAdded?: PasswordAddedSender;
}
/** Sends through the gym's SMTP settings, falling back to the install's. */
export function smtpMailer(smtp: SmtpResolver) {
  return async (gymId: string): Promise<Email | null> => {
    const config = await smtp.config(gymId);
    return config ? new SmtpEmail(config) : null;
  };
}
/** The gym marker (and the audit beside it) that records the once-only leftover staff password cleanup. */
const leftoverPasswordsChecked = 'auth.leftover_staff_passwords_checked' as const;
const checked = async (tx: Transaction, gymId: string) => (await readGymMarker(tx, leftoverPasswordsChecked, gymId)) !== undefined;
export function createStaffInvitationService(options: StaffInvitationOptions) {
  const accounts = createAccountService(options.config, options.database), store = createInvitationStore(options.database);
  const scope = options.scope ?? forGym, deliveries = createEmailDeliveries({ scope });
  const t = createContextTranslator();
  async function passwordRequired(gymId: string) {
    return options.config.tenancy === 'single' && passwordLogin(options.config, await options.smtpConfigured(gymId));
  }
  /** Whether a role granted now must not keep a password: the gym signs in by login link, so nobody proved one. */
  async function removesLeftoverPassword(gymId: string) {
    return options.config.tenancy === 'single' && !(await passwordRequired(gymId));
  }
  return {
    passwordRequired,
    removesLeftoverPassword,
    /** The gym's name, under the acceptance page's title as on the sign-in card. */
    async gymName(gymId: string): Promise<string> {
      return (await scope(gymId, tx => readGymSettings(tx, gymId))).name;
    },
    /** Where a role grant that removes a password runs: the only gym scope that sees logins' passwords. */
    credentialScope: accounts.forGym,
    async inviteStaff(actor: StaffActor, input: InviteStaffRequest, origin: string): Promise<InviteStaffResponse> {
      assertNoTransaction('staff.inviteStaff');
      if (!['admin', 'coach', 'front_desk'].includes(input.role)) throw new AppError('forbidden', 'Owner assignment is not permitted');
      const mailer = input.delivery === 'email' ? await options.mailer(actor.gymId) : null;
      if (input.delivery === 'email' && !mailer) throw new AppError('unavailable', 'Staff invitations require SMTP for email delivery');
      const url = new URL('/staff-invitation', origin);
      if (!['https:', 'http:'].includes(url.protocol)) throw new AppError('invalid_request', 'Invalid gym origin');
      const email = input.email.trim().toLowerCase();
      // The generation is the attempt: a retry finds the first attempt, and a deliberate resend has a new generation.
      const command = input.delivery === 'email'
        ? { key: `staff.invitation:${recipientDigest(email)}:${input.sendGeneration.toLowerCase()}`, digest: commandDigest([input.role]) } : null;
      if (command) {
        // Before anything below can refuse an accepted invitation, provision its user again or replace its emailed link.
        const replayed = await scope(actor.gymId, async tx => {
          await assertStaffManager(tx, actor.actorUserId);
          return deliveries.replay(tx, actor.gymId, command.key, command.digest);
        });
        if (replayed) return { data: { delivery: 'email', staffRole: staffRoleSchema.parse(replayed.result), ...(replayed.outcome ? { outcome: replayed.outcome } : {}) } };
      }
      let result: { staffRole: InviteStaffResponse['data']['staffRole']; token: string; reservation: EmailReservation | null; locale: Locale } | undefined;
      // One read of the gym's mode, so the refusal and the removal can't both be skipped if SMTP changes meanwhile.
      const passwordMode = await passwordRequired(actor.gymId), removePassword = options.config.tenancy === 'single' && !passwordMode;
      await accounts.provisionUser(actor.gymId, email, email, actor.clock, async (tx, userId) => {
        await assertStaffManager(tx, actor.actorUserId);
        const reservation = command && await deliveries.reserve(tx, actor.gymId, command.key, command.digest);
        // An erasure's cleanup may have removed the login since it was found by address.
        await assertLoginKept(tx, userId);
        const [row] = await tx.insert(staffRoles).values({ gymId: actor.gymId, userId, role: input.role, createdAt: actor.clock.now() }).onConflictDoNothing().returning();
        // Password mode never proves an address, and the role works before its invitation is accepted: a login someone
        // already set a password for at this address could be someone else's. Throwing rolls back the role and identity.
        if (row && passwordMode && await hasCredential(tx, userId))
          throw new AppError('conflict', 'This address already has a login. Use another address.', { reason: ['existing_login'] });
        // Outside password mode the invitee signs in by login link; a password set earlier must never sign in as staff later.
        if (row && removePassword) await removeUnprovenPassword(tx, { gymId: actor.gymId, userId, actorUserId: actor.actorUserId, clock: actor.clock });
        const current = row ?? (await tx.select().from(staffRoles).where(eq(staffRoles.userId, userId)))[0];
        if (!current || current.role !== input.role) throw new AppError('conflict', 'Account already has a different staff role');
        const binding = { userId, staffRoleId: current.id, role: input.role, revision: current.revision };
        // Only a still-pending invitation can be resent; accepted staff are never reinvited.
        if (!row && !await store.outstanding(tx, binding)) throw new AppError('conflict', 'Account is already staff');
        if (row) await staffAudit(tx, actor, 'staff.role_granted', 'staff_role', row.id);
        const token = await store.issue(tx, actor.gymId, binding, actor.clock);
        await staffAudit(tx, actor, 'staff.invited', 'staff_role', current.id);
        const staffRole = staffRoleRecord(current);
        if (reservation) await deliveries.remember(tx, reservation, staffRole);
        // The invitee's own language, else the gym's: a new invitee has no profile yet.
        result = { staffRole, token, reservation, locale: await readStaffLocale(tx, actor.gymId, userId) };
      });
      if (!result) throw new AppError('internal', 'Invitation creation failed');
      // Fragments keep the bearer token out of request URLs, access logs and referrers.
      url.hash = result.token;
      if (input.delivery === 'print') return { data: { delivery: 'print', staffRole: result.staffRole, invitationUrl: url.toString() } };
      const locale = result.locale;
      const sent = await deliveries.attempt(result.reservation!, mailer!, () => withLocale(locale, () => ({ to: email, ...renderStaffInvitation(url.toString(), t) })));
      if (sent.status !== 'sent') throw new AppError('unavailable', 'Staff invitation was not delivered');
      return { data: { delivery: 'email', staffRole: result.staffRole } };
    },
    /**
     * Once per gym: roles made before invitations and grants removed a leftover password keep the login's old one. On a
     * single-gym install outside password mode, removes the password of every non-owner staff login whose role predates
     * this run and ends its sessions in the gym; in password mode, or in `multi` mode, removes nothing. Either way it
     * records the run with a gym marker (and a gym audit as history), so a later run removes nothing. Returns how many
     * passwords it removed.
     */
    async removeLeftoverStaffPasswords(gymId: string, clock: Clock): Promise<number> {
      assertNoTransaction('staff.removeLeftoverStaffPasswords');
      // Every daily run after the first ends here: one read, no lock, and the gym's SMTP settings left unread.
      if (await accounts.forGym(gymId, tx => checked(tx, gymId))) return 0;
      // Read before the transaction: the mode may read the gym's SMTP settings.
      const removing = await removesLeftoverPassword(gymId);
      return accounts.forGym(gymId, async tx => {
        // Concurrent first runs take turns on the gym's own lock, which holds in a gym with no staff role to lock too, and
        // the later one then sees the first one's marker.
        // eslint-disable-next-line database/system-tables -- Transaction-scoped advisory lock only, with the gym ID bound as data.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${leftoverPasswordsChecked + ':' + gymId}, 0))`);
        const now = clock.now();
        // The marker goes in first: its unique key lets one run per gym through even if the lock were ever bypassed,
        // and a run that fails below rolls it back with everything else.
        if (!await setGymMarkerOnce(tx, { gymId, key: leftoverPasswordsChecked, subjectId: gymId, at: now })) return 0;
        // A login holds one role per gym (`staff_roles_gym_user_key`), so an owner is never among these. Their rows stay
        // locked for this one run, so a role changed meanwhile waits for its password's removal.
        const roles = await tx.select({ userId: staffRoles.userId }).from(staffRoles)
          .where(and(inArray(staffRoles.role, ['admin', 'coach', 'front_desk']), lt(staffRoles.createdAt, now)))
          .orderBy(asc(staffRoles.id)).for('update');
        let removed = 0;
        if (removing) for (const userId of new Set(roles.map(row => row.userId)))
          if (await removeUnprovenPassword(tx, { gymId, userId, actorUserId: null, clock })) removed++;
        await writeAudit(tx, { gymId, actorKind: 'system', action: leftoverPasswordsChecked, targetType: 'gym', targetId: gymId,
          after: { removed }, occurredAt: now });
        return removed;
      });
    },
    async acceptInvitation(gymId: string, raw: AcceptStaffInvitationRequest, clock: Clock) {
      const input = acceptStaffInvitationRequestSchema.parse(raw);
      const { passwordAdded } = await store.accept({ gymId, token: input.token, password: input.password, passwordMode: await passwordRequired(gymId), clock }, async (tx, binding) => {
        const [role] = await tx.select().from(staffRoles).where(eq(staffRoles.id, binding.staffRoleId)).for('update');
        if (!role || role.userId !== binding.userId || role.role !== binding.role || role.revision !== binding.revision)
          throw new AppError('not_found', 'Invitation is invalid or expired');
        // Install-wide identity names are left intact; gym presentation belongs to staff profiles.
        await tx.insert(staffProfiles).values({ gymId, userId: binding.userId, displayName: input.name, createdAt: clock.now() }).onConflictDoNothing();
        await writeAudit(tx, { gymId, actorKind: 'user', actorUserId: binding.userId, action: 'staff.invitation_accepted', targetType: 'staff_role', targetId: role.id, occurredAt: clock.now() });
      });
      tellPasswordAdded({ gymId, added: passwordAdded, send: options.sendPasswordAdded, clock, scope });
      return { data: null };
    },
  };
}
export type StaffInvitationService = ReturnType<typeof createStaffInvitationService>;
