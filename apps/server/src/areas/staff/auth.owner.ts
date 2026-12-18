// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { auditActor, staffRoles, writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { clock as defaultClock } from '../../core/clock.js';
import { alreadyCreated, ownerProvisionedAction, provisionedOwners } from '../../core/tenancy-bootstrap.js';
import { createAccountService, type AccountService, type ProvisionAccount, type ProvisionActor } from '../../infra/auth/accounts.js';
import { authConfig } from '../../infra/auth/config.js';
import { assertLoginKept } from '../../infra/auth/erased-login.js';
import { createAuthService } from '../../infra/auth/service.js';
import { createAuthEmailSender } from '../../infra/auth/delivery.js';
import { smtpFromEnvironment, type SmtpResolver } from '../settings/smtp.js';

export interface OwnerBootstrap {
  gymId: string;
  email: string;
  name: string;
  origin: string;
  /** Setup may create a password owner when email delivery is unavailable. */
  password?: string;
  /**
   * Who sets the owner up, for the `auth.owner_provisioned` audit row and an emailed owner's `auth.user_created` row;
   * the system by default (setup's password owner is always created by the system).
   */
  actor?: ProvisionActor;
}
export interface OwnerBootstrapResult { userId: string; delivery: 'email' | 'password'; }
export type ProvisionOwner = (input: OwnerBootstrap) => Promise<OwnerBootstrapResult>;

/**
 * Shared by gym creation and setup. A delivery failure leaves a retryable owner: once an emailed owner was made, a retry
 * grants nothing. It sends the link while that person has a role in the gym, else answers `already_created`.
 */
export function createOwnerService(options: {
  accounts: Pick<AccountService, 'provisionUser' | 'createPasswordUser'>;
  sendMagicLink(input: OwnerBootstrap): Promise<void>;
  clock?: Clock;
}): ProvisionOwner {
  const clock = options.clock ?? defaultClock;
  return async (input) => {
    assertNoTransaction('auth.provisionOwner');
    const email = input.email.trim().toLowerCase(), actor = input.actor ?? { kind: 'system' };
    // The sign-in sender writes the link in the owner's own language: their staff profile's, else the gym's.
    const grant: ProvisionAccount = async (tx, userId) => {
      // An erasure's cleanup may have removed the login since it was found by address.
      await assertLoginKept(tx, userId);
      const [created] = await tx.insert(staffRoles).values({ gymId: input.gymId, userId, role: 'owner', createdAt: clock.now() })
        .onConflictDoNothing({ target: [staffRoles.gymId, staffRoles.userId] }).returning({ id: staffRoles.id });
      if (!created) {
        const [existing] = await tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, userId));
        if (existing?.role !== 'owner') throw new AppError('conflict', 'Account already has a different staff role');
      } else await writeAudit(tx, { gymId: input.gymId, ...auditActor(actor), action: ownerProvisionedAction, targetType: 'user', targetId: userId, occurredAt: clock.now() });
    };
    const grantOnce: ProvisionAccount = async (tx, userId) => {
      const owners = await provisionedOwners(tx, input.gymId);
      if (!owners.length) return grant(tx, userId);
      const [role] = await tx.select({ id: staffRoles.id }).from(staffRoles).where(eq(staffRoles.userId, userId));
      // The owner may have changed their sign-in email since: whoever has the old address now isn't them. Throwing also
      // takes back a login this retry made for it.
      if (!role || !owners.includes(userId)) throw alreadyCreated(input.gymId);
    };
    if (input.password !== undefined) {
      const user = await options.accounts.createPasswordUser(input.gymId, email, input.name, input.password, clock, grant);
      return { userId: user.userId, delivery: 'password' };
    }
    const user = await options.accounts.provisionUser(input.gymId, email, input.name, clock, grantOnce, actor);
    await options.sendMagicLink({ ...input, email });
    return { userId: user.id, delivery: 'email' };
  };
}

/** Without a resolver, only the install's `SMTP_*` settings are used (a new gym has none of its own). */
export function createDefaultOwnerService(smtp?: SmtpResolver): ProvisionOwner {
  const config = authConfig();
  const fallback = smtpFromEnvironment();
  const smtpFor = smtp ? (gymId: string) => smtp.config(gymId) : async () => fallback;
  const auth = createAuthService({ config, sendMagicLink: createAuthEmailSender(smtpFor) });
  return createOwnerService({ accounts: createAccountService(config), async sendMagicLink(input) {
    if (!await smtpFor(input.gymId)) throw new AppError('unavailable', 'Owner email delivery requires SMTP');
    await auth.bind({ gymId: input.gymId, origin: input.origin, clientIp: '127.0.0.1', smtpConfigured: true }).sendLoginLink(input.email);
  } });
}
