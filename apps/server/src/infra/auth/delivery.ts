// SPDX-License-Identifier: AGPL-3.0-only
import { createContextTranslator, currentLanguage, withLocale } from '../../core/language.js';
import { commandDigest, createEmailDeliveries, loginLinkKeyPrefix, SmtpEmail, type Email, type EmailDeliveries, type SmtpConfig } from '../email/index.js';
import { renderPortalSignInLink } from '../../emails/portal/auth.js';
import { renderAuthLink } from '../../emails/staff/auth.js';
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
