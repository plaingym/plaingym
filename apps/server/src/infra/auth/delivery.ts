// SPDX-License-Identifier: AGPL-3.0-only
import { createContextTranslator } from '../../core/language.js';
import { commandDigest, createEmailDeliveries, loginLinkKeyPrefix, SmtpEmail, type Email, type EmailDeliveries, type SmtpConfig } from '../email/index.js';
import { renderAuthLink } from '../../emails/staff/auth.js';

/**
 * Sends each login link through the issuing gym's SMTP settings (its own, or the install's). The key names the link
 * itself, whose token Better Auth creates for one request, so asking again gets a new link and a new email, and only
 * sending the same link twice is refused. The URL is hashed, so a key never holds a credential. The hourly delivery
 * upkeep deletes the row once the five-minute link has expired and no attempt can still be in flight.
 */
export function createAuthEmailSender(smtpFor: (gymId: string) => Promise<SmtpConfig | null>,
  deliveries: EmailDeliveries = createEmailDeliveries(), transport: (config: SmtpConfig) => Email = config => new SmtpEmail(config)) {
  // Written in the language of whoever it is for: the caller sets it with `withLocale`, else the request's.
  const t = createContextTranslator();
  return async (input: { email: string; url: string; gymId: string }) => {
    const config = await smtpFor(input.gymId);
    if (!config) throw new Error('Login email is not configured for this gym');
    const result = await deliveries.send(input.gymId, loginLinkKeyPrefix + commandDigest([input.url]), transport(config),
      { to: input.email, ...renderAuthLink(input.url, t) });
    if (result.status === 'suppressed') throw new Error('Login email was not delivered');
  };
}
