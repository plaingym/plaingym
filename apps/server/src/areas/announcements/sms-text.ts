// SPDX-License-Identifier: AGPL-3.0-only
// An announcement's text message: what the gym typed, framed by an opt-out line in the language of whoever reads it.
import { AppError } from '@plaingym/shared';
import { createContextTranslator } from '../../core/language.js';
import messages from '../../../../../locales/en/announcements/send.json' with { type: 'json' };

const t = createContextTranslator({ 'announcements/send': messages });

/** The text without the gym's name, which `MemberSms` puts in front: the typed body and the current language's STOP line. */
export function readerSmsText(body: string): string {
  return `${body.trim()}\n${t('announcements/send:smsStopLine')}`;
}

/** The whole text as a phone receives it, in the current language. */
export function readerSmsBody(gymName: string, body: string): string {
  return `${gymName}: ${readerSmsText(body)}`;
}

/** `readerSmsBody`, refusing a text over 480 characters. */
export function checkedAnnouncementSms(gymName: string, body: string): string {
  const text = readerSmsBody(gymName, body);
  if (text.length > 480) {
    throw new AppError('invalid_request', 'Announcement text including the gym name and STOP line must be at most 480 characters',
      { sms: ['too_long'], reason: ['sms_too_long'] });
  }
  return text;
}
