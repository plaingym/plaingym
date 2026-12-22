// SPDX-License-Identifier: AGPL-3.0-only
import type { EmailTemplate } from '../../core/registry.js';
import { createElement } from 'react';
import { createTranslator, englishLanguage, type TranslationValues, type Translator } from '@plaingym/shared';
import { createContextTranslator, currentFormattingLocale, currentLanguage } from '../../core/language.js';
import { locales } from '@plaingym/shared/locales';
import { formatMinorUnits } from '@plaingym/shared/money';
import { zonedInstant } from '@plaingym/shared/time';
import { EmailButton, EmailHeading, EmailText, renderEmail } from '../_shared/index.js';

export const templates: readonly EmailTemplate[] = [];

const fallback = createTranslator(locales.en ?? {}), inLanguage = createContextTranslator();
type OwedInvoice = { number: number | string; url: string; processorCents: number; excessCents: number; disputed: boolean; manualCents: number };
type AlertContent = { kind: 'cardExpiry'; dueOn: string; expiryMonth: number; expiryYear: number; url: string }
  | { kind: 'dispute'; number: number | string; disputeId: string; status: string; url: string }
  // `parts`: each invoice that holds money of the lesson, with its own amounts and link. A card or bank part, or a manual one,
  // that stands on several of them is named with each one's amount.
  // `privateRefundOwedStripe`: a card or bank part (`processorCents`) was left to staff too, as Stripe was disconnected, or
  // with `otherCurrency` as Stripe took it in another currency than the invoice's, whose own amount is the one to refund.
  // `excessCents` is what Stripe took beside the invoice, which its refunds give back first: the amount to refund there has
  // it too, and a paragraph names it.
  // With `unanswered`, the app had asked Stripe for that refund and got no answer, so it may already be made.
  // With `disputed`, a warning to check that invoice's dispute comes first.
  | { kind: 'privateRefundOwed' | 'privateRefundOwedStripe'; student: string | null; lessonType: string; startsAt: Date;
    otherCurrency?: boolean; unanswered?: boolean; currency: string; parts: readonly OwedInvoice[] };
type OwedContent = Extract<AlertContent, { parts: unknown }>;

/** The paragraphs and buttons of the alert about a cancelled private lesson's payment owed back. */
function owedBack(input: OwedContent, t: Translator, timezone: string) {
  const language = currentFormattingLocale(), stripe = input.kind === 'privateRefundOwedStripe';
  const money = (cents: number) => formatMinorUnits(cents, input.currency, language);
  const lesson = { lessonType: input.lessonType, student: input.student ?? t('billing/alerts:privateRefundOwedStudentFallback'),
    when: new Intl.DateTimeFormat(language, { dateStyle: 'long', timeStyle: 'short', timeZone: timezone }).format(input.startsAt) };
  const text = (messageKey: string, values: TranslationValues) => createElement(EmailText, { t, messageKey: 'billing/alerts:' + messageKey, values });
  /** One part of the money, on the invoices that hold it: `Several` messages list each with its amount. */
  const part = (amount: (row: OwedInvoice) => number) => {
    const rows = input.parts.filter(row => amount(row) > 0);
    return { suffix: rows.length > 1 ? 'Several' : '', cents: rows.reduce((sum, row) => sum + amount(row), 0), number: rows[0]?.number ?? '',
      invoices: new Intl.ListFormat(language, { style: 'long', type: 'conjunction' }).format(rows.map(row =>
        t('billing/alerts:privateRefundOwedOnInvoice', { amount: money(amount(row)), number: row.number }))) };
  };
  const manual = part(row => row.manualCents), card = part(row => row.processorCents > 0 ? row.processorCents + row.excessCents : 0);
  const manualValues = { ...lesson, number: manual.number, invoices: manual.invoices, amount: money(manual.cents) };
  const excess = input.parts.reduce((sum, row) => sum + row.excessCents, 0);
  const cardValues = { ...lesson, number: card.number, invoices: card.invoices, processorAmount: money(card.cents), excessAmount: money(excess) };
  const several = input.parts.length > 1;
  return [
    ...stripe ? [
      ...input.parts.filter(row => row.disputed).map(row => text('privateRefundOwedStripeDisputed', { number: row.number })),
      text((input.otherCurrency ? 'privateRefundOwedStripeCurrency' : input.unanswered ? 'privateRefundOwedStripeUnanswered'
        : 'privateRefundOwedStripeBody') + card.suffix, cardValues),
      ...excess > 0 ? [text('privateRefundOwedStripeExcess', cardValues)] : [],
      ...manual.cents > 0 ? [text('privateRefundOwedStripeManual' + manual.suffix, manualValues)] : [],
    ] : [text('privateRefundOwedBody' + manual.suffix, manualValues)],
    ...input.parts.map(row => createElement('div', several ? { style: { marginBottom: '12px' } } : null, createElement(EmailButton, { t,
      messageKey: several ? 'billing/alerts:privateRefundOwedInvoiceButton' : `billing/alerts:${input.kind}Button`, values: { number: row.number }, href: row.url }))),
  ];
}

export function renderBillingAlert(input: AlertContent & {
  timezone: string; gymName?: string | undefined;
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
  } : input.kind === 'dispute' ? { number: input.number, disputeId: input.disputeId, status: input.status } : {};
  const subjectKey = `billing/alerts:${input.kind}Subject`;
  return renderEmail({ gymName: input.gymName?.trim() || t('billing/alerts:gymNameFallback'),
    language: currentLanguage(), t,
    subjectKey, subjectValues: values, footerKey: 'billing/alerts:footer',
    children: createElement('div', null,
      createElement(EmailHeading, { t, messageKey: subjectKey, values }),
      ...'parts' in input ? owedBack(input, t, input.timezone) : [
        createElement(EmailText, { t, messageKey: `billing/alerts:${input.kind}Body`, values }),
        createElement(EmailButton, { t, messageKey: `billing/alerts:${input.kind}Button`, href: input.url })]),
  });
}
