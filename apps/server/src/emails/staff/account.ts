// SPDX-License-Identifier: AGPL-3.0-only
import type { RenderedEmail } from '../../core/registry.js';
import type { Translator } from '@plaingym/shared';
import { escape, fragment } from './fragment.js';
/** Sent to the new address: the change applies only when this link is opened. */
export function renderEmailChangeLink(url: string, gymName: string, t: Translator): RenderedEmail {
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Invalid confirmation URL');
  const subject = t('auth/account:changeSubject', { gym: gymName }), description = t('auth/account:changeDescription', { gym: gymName });
  const ignore = t('auth/account:changeIgnore'), button = t('auth/account:changeButton');
  return { subject, html: fragment(`<p>${escape(description)}</p><p><a href="${escape(url)}">${escape(button)}</a></p><p>${escape(ignore)}</p>`),
    text: `${description}\n\n${button}: ${url}\n\n${ignore}` };
}
/**
 * Sent to the current address first when the login has no password to prove itself with: opening this link sends the new
 * address its own link. Names the new address only masked.
 */
export function renderEmailChangeProofLink(url: string, maskedNewEmail: string, gymName: string, t: Translator): RenderedEmail {
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Invalid confirmation URL');
  const subject = t('auth/account:proofSubject', { gym: gymName });
  const description = t('auth/account:proofDescription', { gym: gymName, email: maskedNewEmail });
  const ignore = t('auth/account:proofIgnore', { gym: gymName }), button = t('auth/account:proofButton');
  return { subject, html: fragment(`<p>${escape(description)}</p><p><a href="${escape(url)}">${escape(button)}</a></p><p>${escape(ignore)}</p>`),
    text: `${description}\n\n${button}: ${url}\n\n${ignore}` };
}
/**
 * Sent to the old address once the change has applied. Names the new address only masked. `unsent` is what notices about
 * the login's password were still to say to the old address, which they can no longer reach: one was `set`, or `removed`.
 */
export function renderEmailChangedNotice(maskedNewEmail: string, gymName: string, unsent: { set: boolean; removed: boolean }, t: Translator): RenderedEmail {
  const subject = t('auth/account:noticeSubject', { gym: gymName });
  const parts = [t('auth/account:noticeDescription', { gym: gymName, email: maskedNewEmail }),
    ...unsent.removed ? [t('auth/account:noticePasswordRemoved')] : [], ...unsent.set ? [t('auth/account:noticePasswordSet', { gym: gymName })] : [],
    t('auth/account:noticeHelp', { gym: gymName })];
  return { subject, html: fragment(parts.map(part => `<p>${escape(part)}</p>`).join('')), text: parts.join('\n\n') };
}
/**
 * Sent to a login whose first login link removed a password set before anyone proved the address. It says to ask for a new
 * password only with `passwordLogin`: a gym without password sign-in can't set one.
 */
export function renderPasswordRemovedNotice(gymName: string, passwordLogin: boolean, t: Translator): RenderedEmail {
  const subject = t('auth/account:passwordRemovedSubject', { gym: gymName });
  const description = t('auth/account:passwordRemovedDescription', { gym: gymName });
  const help = t('auth/account:passwordRemovedHelp') + (passwordLogin ? ' ' + t('auth/account:passwordRemovedNew', { gym: gymName }) : '');
  return { subject, html: fragment(`<p>${escape(description)}</p><p>${escape(help)}</p>`), text: `${description}\n\n${help}` };
}
/**
 * Sent to a login's address when its first login link proves it while the login keeps a password set before: it says the
 * password exists, never what it is. It offers staff setting a new one only with `passwordLogin`: a gym without password
 * sign-in can't, and the password can't sign in there either, but sessions it opened before may still stand, so there it
 * says to contact the gym.
 */
export function renderPasswordKeptNotice(gymName: string, passwordLogin: boolean, t: Translator): RenderedEmail {
  const subject = t('auth/account:passwordKeptSubject', { gym: gymName });
  const description = t('auth/account:passwordKeptDescription', { gym: gymName });
  const help = t(passwordLogin ? 'auth/account:passwordKeptHelp' : 'auth/account:passwordKeptOff', { gym: gymName });
  return { subject, html: fragment(`<p>${escape(description)}</p><p>${escape(help)}</p>`), text: `${description}\n\n${help}` };
}
/**
 * Sent to a login's address when a first password was added to a login whose address was already proved (an accepted
 * invitation): no first link is involved, so it says what was done, never what the password is, and what to do if the
 * reader didn't set it. Only a gym with password sign-in accepts a password, so it always offers a new one.
 */
export function renderPasswordAddedNotice(gymName: string, t: Translator): RenderedEmail {
  const subject = t('auth/account:passwordAddedSubject', { gym: gymName });
  const description = t('auth/account:passwordAddedDescription', { gym: gymName });
  const help = t('auth/account:passwordAddedHelp', { gym: gymName });
  return { subject, html: fragment(`<p>${escape(description)}</p><p>${escape(help)}</p>`), text: `${description}\n\n${help}` };
}
/**
 * Sent to a login's address when a staff reset gave the login its first password after its address was proved. As
 * `renderPasswordAddedNotice`, but staff set the password, so nobody accepted anything.
 */
export function renderPasswordSetByStaffNotice(gymName: string, t: Translator): RenderedEmail {
  const subject = t('auth/account:passwordAddedSubject', { gym: gymName });
  const description = t('auth/account:passwordSetByStaffDescription', { gym: gymName });
  const help = t('auth/account:passwordSetByStaffHelp', { gym: gymName });
  return { subject, html: fragment(`<p>${escape(description)}</p><p>${escape(help)}</p>`), text: `${description}\n\n${help}` };
}
/** Sent to the typed address instead of a confirmation link when it already has a login. */
export function renderEmailInUseNotice(gymName: string, t: Translator): RenderedEmail {
  const subject = t('auth/account:inUseSubject', { gym: gymName });
  const description = t('auth/account:inUseDescription', { gym: gymName });
  return { subject, html: fragment(`<p>${escape(description)}</p>`), text: description };
}
/** Sent to the old address when the change is requested, before any confirmation. */
export function renderEmailChangeRequestedNotice(maskedNewEmail: string, gymName: string, t: Translator): RenderedEmail {
  const subject = t('auth/account:requestNoticeSubject', { gym: gymName });
  const description = t('auth/account:requestNoticeDescription', { gym: gymName, email: maskedNewEmail });
  const help = t('auth/account:requestNoticeHelp', { gym: gymName });
  return { subject, html: fragment(`<p>${escape(description)}</p><p>${escape(help)}</p>`), text: `${description}\n\n${help}` };
}
