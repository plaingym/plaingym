// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNotNull } from 'drizzle-orm';
import { databaseCode, forGym, isConnectionError, staffProfiles, staffRoles } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import { personLocale, withLocale, type Locale } from '../../core/language.js';
import type { RenderedEmail } from '../../core/registry.js';
import { parseEncryptionKey } from '../../core/secrets.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { createAccountService } from '../../infra/auth/accounts.js';
import { authConfig } from '../../infra/auth/config.js';
import { createEmailDeliveries, DeliveryError, recipientDigest, SmtpEmail, type Email, type SmtpConfig } from '../../infra/email/index.js';
import { createSmtpResolver } from '../settings/smtp.js';
import { createSettingsService } from '../settings/settings.js';
import { renderAutoUpdateNotice } from '../../emails/health/auto-update.js';
import { describeAttempt, formatAutoUpdateTime, updateChannel, updaterMode, type AutoUpdateAttempt } from './auto-update.js';

export interface AutoUpdateNoticeOptions {
  env?: NodeJS.ProcessEnv;
  scope?: typeof forGym;
  clock?: Clock;
  owners?: (gymId: string) => Promise<string[]>;
  /** An owner's login address, which matches their own language to their copy of the notice. */
  userEmail?: (gymId: string, userId: string) => Promise<string | null | undefined>;
  transport?: (config: SmtpConfig) => Email & { close?: () => void };
}
/** Retrying unchanged local settings or rendering cannot make this notice sendable. */
export class PermanentAutoUpdateNoticeError extends Error {}
class TemporaryAutoUpdateNoticeLookupError extends Error {}
async function lookup<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (isConnectionError(error) || ['40001', '40P01', '55P03', '57014', '53100', '53200'].includes(databaseCode(error) ?? '')) {
      throw new TemporaryAutoUpdateNoticeLookupError(error instanceof Error ? error.message : 'Automatic update notice lookup failed', { cause: error });
    }
    throw error;
  }
}
/** Only a definite non-send or a database failure that can clear warrants another hourly attempt. */
export function retryableAutoUpdateNoticeError(error: unknown): boolean {
  if (error instanceof DeliveryError) return error.acceptance === 'not_accepted';
  return error instanceof TemporaryAutoUpdateNoticeLookupError;
}
/**
 * A release the updater refused for its manifest itself: the host reports it again each night until a fixed one is out.
 * A rollback floor above the running version or a failed local key copy has its own reason, which sends no notice.
 */
const refusal = (attempt: AutoUpdateAttempt) => attempt.result === 'skipped' && ['signature_invalid', 'manifest_invalid'].includes(attempt.reason ?? '');
/**
 * Called by the host's record command. A replay uses the same durable per-attempt, per-owner delivery key; a refused
 * release's key names only the version and the reason, so each owner hears about each refusal once, however many
 * nights repeat it, and a later different refusal of the same version is its own notice.
 */
export function createAutoUpdateNotices(options: AutoUpdateNoticeOptions = {}) {
  const env = options.env ?? process.env, scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  /** The gym's locale, and by login address the locale of each owner who chose a language of their own. */
  async function ownerLocales(gymId: string, withOwners: boolean): Promise<{ gym: Locale; own: ReadonlyMap<string, Locale> }> {
    const { gym, chosen } = await scope(gymId, async tx => ({
      gym: await readGymLocale(tx, gymId),
      chosen: withOwners ? await tx.select({ userId: staffRoles.userId, language: staffProfiles.language }).from(staffRoles)
        .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, staffRoles.gymId), eq(staffProfiles.userId, staffRoles.userId)))
        .where(and(eq(staffRoles.role, 'owner'), isNotNull(staffProfiles.language))) : [],
    }));
    const own = new Map<string, Locale>();
    if (chosen.length) {
      const userEmail = options.userEmail ?? ((id: string, userId: string) => createAccountService(authConfig(env)).userEmail(id, userId));
      for (const owner of chosen) {
        const address = await userEmail(gymId, owner.userId);
        if (address) own.set(address.trim().toLowerCase(), personLocale(owner.language, gym));
      }
    }
    return { gym: personLocale(null, gym), own };
  }
  return async (gymId: string, attempt: AutoUpdateAttempt): Promise<void> => {
    if (env.TENANCY === 'multi' || (!['rolled_back', 'failed'].includes(attempt.result) && !refusal(attempt))) return;
    let smtp;
    try { smtp = createSmtpResolver({ key: parseEncryptionKey(env.APP_ENCRYPTION_KEY ?? ''), env, scope }); }
    catch (error) { throw new PermanentAutoUpdateNoticeError('Automatic update notice settings are invalid', { cause: error }); }
    const config = await lookup(() => smtp.config(gymId));
    if (!config) return;
    const owners = options.owners ?? ((id: string) => createAccountService(authConfig(env)).staffEmails(id, ['owner']));
    const [recipients, gym] = await Promise.all([lookup(() => owners(gymId)), lookup(() => createSettingsService({ scope, clock }).get(gymId))]);
    // Owners get separate messages, each in their own language, else the gym's.
    const addresses = [...new Set(recipients.map(address => address.trim().toLowerCase()))];
    const locales = await lookup(() => ownerLocales(gymId, addresses.length > 0));
    const render = (locale: Locale) => withLocale(locale, () => renderAutoUpdateNotice({ gymName: gym.name, timezone: gym.timezone,
      time: formatAutoUpdateTime(attempt.attemptedAt, gym.timezone),
      message: describeAttempt(true, attempt, new Date(attempt.attemptedAt), { timezone: gym.timezone }, updaterMode(env), updateChannel(env)).message }));
    const rendered = new Map<string, RenderedEmail>();
    const messages: { to: string; mail: RenderedEmail }[] = [];
    try {
      // The gym's own version is rendered even with nobody to send it to, so a notice that can't be rendered says so.
      for (const to of addresses.length ? addresses : [null]) {
        const locale = (to === null ? undefined : locales.own.get(to)) ?? locales.gym;
        const mail = rendered.get(locale.language) ?? await render(locale);
        rendered.set(locale.language, mail);
        if (to !== null) messages.push({ to, mail });
      }
    } catch (error) { throw new PermanentAutoUpdateNoticeError('Automatic update notice could not be rendered', { cause: error }); }
    const deliveries = createEmailDeliveries({ scope, clock }), email = options.transport?.(config) ?? new SmtpEmail(config);
    const errors: unknown[] = [];
    try {
      // Neither the owners' addresses nor SMTP credentials reach an audit row.
      for (const { to, mail } of messages) {
        const key = refusal(attempt) && attempt.toVersion ? `auto-update:refused:${attempt.toVersion}:${attempt.reason}:${recipientDigest(to)}`
          : `auto-update:${new Date(attempt.attemptedAt).toISOString()}:${attempt.toVersion}:${recipientDigest(to)}`;
        // One owner's failed send must not keep the notice from the others.
        try { await deliveries.send(gymId, key, email, { ...mail, to }); } catch (error) { errors.push(error); }
      }
    } finally { email.close?.(); }
    // A definite non-send wins, so the host retries it; the delivery keys skip owners already sent to.
    if (errors.length) throw errors.find(retryableAutoUpdateNoticeError) ?? errors[0];
  };
}
