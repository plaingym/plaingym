// SPDX-License-Identifier: AGPL-3.0-only
import { createContextTranslator, currentLanguage, withLocale } from '../../core/language.js';
import { commandDigest, createEmailDeliveries, loginLinkKeyPrefix, SmtpEmail, type Email, type EmailDeliveries, type SmtpConfig } from '../email/index.js';
import { renderPortalSignInLink } from '../../emails/portal/auth.js';
import { renderAuthLink } from '../../emails/staff/auth.js';
import { renderPasswordAddedNotice, renderPasswordKeptNotice, renderPasswordRemovedNotice } from '../../emails/staff/account.js';
import type { EmailChangeMail } from './email-change.js';
import type { PasswordAddedNotice } from './password-added.js';
import type { PasswordKept, PasswordRemoval } from './service.js';
import { createSignInRecipientReader, type SignInRecipientReader } from './recipient-locale.js';

/**
 * Sends each login link through the issuing gym's SMTP settings (its own, or the install's), in the language of whoever
 * it is for: staff get the staff link, anyone else the portal's. The key names the link itself, whose token Better Auth
 * creates for one request, so asking again gets a new link and a new email, and only sending the same link twice is
 * refused. The URL is hashed, so a key never holds a credential. The hourly delivery upkeep deletes the row once the
 * five-minute link has expired and no attempt can still be in flight.
 */
export function createAuthEmailSender(smtpFor: (gymId: string) => Promise<SmtpConfig | null>,
  deliveries: EmailDeliveries = createEmailDeliveries(), transport: (config: SmtpConfig) => Email = config => new SmtpEmail(config),
  recipientFor: SignInRecipientReader = createSignInRecipientReader()) {
  const t = createContextTranslator();
  return async (input: { email: string; url: string; gymId: string }) => {
    const config = await smtpFor(input.gymId);
    if (!config) throw new Error('Login email is not configured for this gym');
    const recipient = await recipientFor(input.gymId, input.email);
    const message = withLocale(recipient.locale, () => recipient.staff
      ? renderAuthLink(input.url, t) : renderPortalSignInLink(input.url, t, currentLanguage()));
    const result = await deliveries.send(input.gymId, loginLinkKeyPrefix + commandDigest([input.url]), transport(config),
      { to: input.email, ...message });
    if (result.status === 'suppressed') throw new Error('Login email was not delivered');
  };
}

/**
 * Sends the notice that a login's first login link removed its password, through the gym's mail and in the language of
 * the login's own person, as for the link itself. It offers a new password only where the gym has password sign-in.
 */
export function createPasswordRemovedSender(mail: EmailChangeMail, recipientFor: SignInRecipientReader = createSignInRecipientReader()) {
  return async (input: PasswordRemoval) => {
    const prepared = await mail(input.gymId), recipient = await recipientFor(input.gymId, input.email);
    await prepared.email.sendEmail({ to: input.email,
      ...withLocale(recipient.locale, () => renderPasswordRemovedNotice(prepared.gymName, input.passwordLogin, prepared.t)) });
  };
}

/**
 * Sends the notice that a first password was added, by an accepted invitation, to a login whose address a login link had
 * already proved, through the gym's mail and in the login's own language. It says what was done, never what the password is.
 */
export function createPasswordAddedSender(mail: EmailChangeMail, recipientFor: SignInRecipientReader = createSignInRecipientReader()) {
  return async (input: PasswordAddedNotice) => {
    const prepared = await mail(input.gymId), recipient = await recipientFor(input.gymId, input.email);
    await prepared.email.sendEmail({ to: input.email,
      ...withLocale(recipient.locale, () => renderPasswordAddedNotice(prepared.gymName, prepared.t)) });
  };
}

/**
 * Sends the notice that a login's address was proved by its first login link while its password stayed, through the gym's
 * mail and in the login's own language. It says a password exists, never what it is, and offers a new one only where the
 * gym has password sign-in.
 */
export function createPasswordKeptSender(mail: EmailChangeMail, recipientFor: SignInRecipientReader = createSignInRecipientReader()) {
  return async (input: PasswordKept) => {
    const prepared = await mail(input.gymId), recipient = await recipientFor(input.gymId, input.email);
    await prepared.email.sendEmail({ to: input.email,
      ...withLocale(recipient.locale, () => renderPasswordKeptNotice(prepared.gymName, input.passwordLogin, prepared.t)) });
  };
}
