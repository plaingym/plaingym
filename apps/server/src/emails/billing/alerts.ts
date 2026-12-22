// SPDX-License-Identifier: AGPL-3.0-only
import type { EmailTemplate } from '../../core/registry.js';
import { createElement } from 'react';
import { createTranslator, englishLanguage, type Translator } from '@plaingym/shared';
import { createContextTranslator, currentFormattingLocale, currentLanguage } from '../../core/language.js';
import { locales } from '@plaingym/shared/locales';
import { formatMinorUnits } from '@plaingym/shared/money';
import { zonedInstant } from '@plaingym/shared/time';
import { EmailButton, EmailHeading, EmailText, renderEmail } from '../_shared/index.js';

export const templates: readonly EmailTemplate[] = [];

const fallback = createTranslator(locales.en ?? {}), inLanguage = createContextTranslator();
type AlertContent = { kind: 'cardExpiry'; dueOn: string; expiryMonth: number; expiryYear: number }
  | { kind: 'dispute'; number: number | string; disputeId: string; status: string }
  // `privateRefundOwedStripe`: a card or bank part (`processorCents`) was left to staff too, as Stripe was disconnected, or
  // with `otherCurrency` as Stripe took it in another currency than the invoice's, whose own amount is the one to refund.
  // `excessCents` is what Stripe took beside the invoice, which its refunds give back first: the amount to refund there has
  // it too, and a paragraph names it.
  // With `unanswered`, the app had asked Stripe for that refund and got no answer, so it may already be made.
  // With `disputed`, a warning to check the payment's dispute comes first.
  | { kind: 'privateRefundOwed' | 'privateRefundOwedStripe'; number: number | string; student: string | null; lessonType: string; startsAt: Date;
    processorCents: number; excessCents?: number; otherCurrency?: boolean; unanswered?: boolean; disputed?: boolean; manualCents: number; currency: string };
export function renderBillingAlert(input: AlertContent & {
  url: string; timezone: string; gymName?: string | undefined;
}, translator?: Translator) {
  // Rendered in the current locale (the caller's `withLocale`), formats included: another language reads its own
  // catalog; in English the runtime's translator comes first, as before.
  const t: Translator = (key, replacements) => {
    if (currentLanguage() !== englishLanguage) return inLanguage(key, replacements);
    const translated = translator?.(key, replacements);
    return translated && translated !== key ? translated : fallback(key, replacements);
  };
  const language = currentFormattingLocale();
  const values = input.kind === 'cardExpiry' ? {
    dueOn: new Intl.DateTimeFormat(language, { dateStyle: 'long', timeZone: input.timezone })
      .format(zonedInstant(input.dueOn, '12:00', input.timezone, { gap: 'shift' })!),
    expiry: new Intl.DateTimeFormat(language, { month: 'long', year: 'numeric', timeZone: input.timezone })
      .format(zonedInstant(`${input.expiryYear}-${String(input.expiryMonth).padStart(2, '0')}-01`,
        '12:00', input.timezone, { gap: 'shift' })!),
  } : input.kind === 'dispute' ? { number: input.number, disputeId: input.disputeId, status: input.status } : {
    number: input.number, lessonType: input.lessonType, amount: formatMinorUnits(input.manualCents, input.currency, language),
    processorAmount: formatMinorUnits(input.processorCents + (input.excessCents ?? 0), input.currency, language),
    excessAmount: formatMinorUnits(input.excessCents ?? 0, input.currency, language),
    student: input.student ?? t('billing/alerts:privateRefundOwedStudentFallback'),
    when: new Intl.DateTimeFormat(language, { dateStyle: 'long', timeStyle: 'short', timeZone: input.timezone }).format(input.startsAt),
  };
  const subjectKey = `billing/alerts:${input.kind}Subject`;
  return renderEmail({ gymName: input.gymName?.trim() || t('billing/alerts:gymNameFallback'),
    language: currentLanguage(), t,
    subjectKey, subjectValues: values, footerKey: 'billing/alerts:footer',
    children: createElement('div', null,
      createElement(EmailHeading, { t, messageKey: subjectKey, values }),
      input.kind === 'privateRefundOwedStripe' && input.disputed
        ? createElement(EmailText, { t, messageKey: 'billing/alerts:privateRefundOwedStripeDisputed', values }) : null,
      createElement(EmailText, { t, messageKey: input.kind === 'privateRefundOwedStripe' && input.otherCurrency
        ? 'billing/alerts:privateRefundOwedStripeCurrency' : input.kind === 'privateRefundOwedStripe' && input.unanswered
          ? 'billing/alerts:privateRefundOwedStripeUnanswered' : `billing/alerts:${input.kind}Body`, values }),
      input.kind === 'privateRefundOwedStripe' && input.excessCents
        ? createElement(EmailText, { t, messageKey: 'billing/alerts:privateRefundOwedStripeExcess', values }) : null,
      input.kind === 'privateRefundOwedStripe' && input.manualCents > 0
        ? createElement(EmailText, { t, messageKey: 'billing/alerts:privateRefundOwedStripeManual', values }) : null,
      createElement(EmailButton, { t, messageKey: `billing/alerts:${input.kind}Button`, href: input.url })),
  });
}
