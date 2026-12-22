// SPDX-License-Identifier: AGPL-3.0-only
// Billing notices render in the language of the person they reach (their own, else the gym's), with the gym's country
// for formats; a staff address listed without a language reads the gym's (each staff member's own language:
// `staff-notices.language.test.ts`). Amounts stay in the invoice's currency.
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { personLocale, withLocale } from '../../core/language.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeSms } from '../../infra/sms/index.js';
import { renderBillingAlert } from '../../emails/billing/alerts.js';
import { renderPriceChangeNotice } from '../../emails/billing/price-change.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import type { SmsResolver } from '../settings/sms.js';
import { createCardExpirySms } from './alerts/sms.js';
import { householdLocaleIn } from './recipient-locale.js';
import { createTransitionNotifications } from './transitions/notifications.js';
import { createTransitionSmsNotifications } from './transitions/notifications.sms.js';
import { snapshot } from './transitions/store.js';

const db = useTestDatabase(), make = createFactories(db), scope = db.forGym;
const phone = '+12025550123', origin = 'https://gym.example.invalid';
const english = { language: 'en', region: null }, brazil = { language: 'pt-BR', region: 'BR', currency: 'BRL' };

async function fixture(gym: { language: string; region: string | null; currency?: string }, payerLanguage: string | null) {
  const gymId = uuidv7(), clock = new TestClock('2026-11-16T12:00:00Z'), currency = gym.currency ?? 'USD';
  await make('gyms', gymId, { name: 'Test Gym', timezone: 'UTC', currency, memberSmsEnabled: true, memberEmailsEnabled: true,
    language: gym.language, region: gym.region });
  const home = await make('households', gymId, { email: 'payer@example.invalid', phone, phoneE164: phone,
    smsNoticesConsentAt: clock.now(), smsNoticesConsentSource: 'portal' });
  const payer = await make('members', gymId, { householdId: home.id, email: 'payer@example.invalid', language: payerLanguage });
  const invoice = await make('invoices', gymId, { householdId: home.id, number: 7, status: 'past_due', amountCents: 10000, currency });
  const card = await make('paymentMethods', gymId, { householdId: home.id, isDefault: true, expiryMonth: 11, expiryYear: 2026 });
  await make('memberships', gymId, { householdId: home.id, memberId: payer.id, status: 'active', startsOn: '2026-01-01',
    nextDueOn: '2026-12-01', amountCents: 10000, currency });
  const text = new FakeSms(), email = new FakeEmail(), settings = createGymSettingsAccessor({ scope });
  const resolver: SmsResolver = { async resolve(id) { return { gymId: id, name: 'Test Gym', sms: text }; },
    async configured() { return true; }, async status() { return { source: 'gym', unreadable: false }; } };
  const sms = { scope, clock, settings, resolver, prepare: async () => ({ origin }) };
  const notifications = createTransitionNotifications({ scope, clock, settings, staffRecipients: async () => ['owner@example.invalid'],
    prepare: async () => ({ email, origin, gymName: 'Test Gym' }) });
  const notice = () => ({ gymId, generation: uuidv7(), invoice: snapshot(invoice) });
  return { gymId, home, card, text, email, sms, notifications, notice };
}

describe('billing emails in the recipient\'s language', () => {
  it('sends a pt-BR payer at an English gym the receipt and failed-payment notice in Portuguese', async () => {
    const f = await fixture(english, 'pt-BR');
    await f.notifications.receipt(f.notice(), { emailOnly: true });
    await f.notifications.dunning({ ...f.notice(), actionRequired: false });
    const [receipt, failed] = f.email.messages;
    expect(receipt).toMatchObject({ to: 'payer@example.invalid', subject: 'Recibo da fatura 7' });
    expect(receipt!.text).toMatch(/Pagamento de US\$\s100,00 recebido para a fatura 7\. Obrigado\./);
    expect(receipt!.html).toContain('lang="pt-BR"');
    expect(failed!.subject).toBe('Pagamento pendente da fatura 7');
    expect(failed!.text).toContain('Não foi possível cobrar o pagamento da fatura 7.');
  });
  it('sends an English payer at a Brazilian gym English text with the gym\'s currency', async () => {
    const f = await fixture(brazil, 'en');
    await f.notifications.receipt(f.notice(), { emailOnly: true });
    expect(f.email.messages[0]!.subject).toBe('Receipt for invoice 7');
    expect(f.email.messages[0]!.text).toMatch(/Payment of R\$\s?100\.00 received for invoice 7\./);
  });
  it('follows the gym\'s language and formats when the payer has none', async () => {
    const f = await fixture(brazil, null);
    await f.notifications.receipt(f.notice(), { emailOnly: true });
    expect(f.email.messages[0]!.subject).toBe('Recibo da fatura 7');
    expect(f.email.messages[0]!.text).toMatch(/R\$\s100,00/);
  });
  it('writes staff notices in the gym\'s language, whatever the payer\'s', async () => {
    const f = await fixture(brazil, 'en');
    await f.notifications.staffNotice(f.notice());
    expect(f.email.messages[0]).toMatchObject({ to: 'owner@example.invalid', subject: 'Pagamento em duplicidade na fatura 7' });
  });
  it('keeps an English gym\'s notices exactly as before', async () => {
    const f = await fixture(english, null);
    await f.notifications.receipt(f.notice(), { emailOnly: true });
    expect(f.email.messages[0]!.subject).toBe('Receipt for invoice 7');
    expect(f.email.messages[0]!.text).toContain('Payment of $100.00 received for invoice 7. Thank you.');
    expect(f.email.messages[0]!.html).toContain('lang="en"');
  });
});

describe('billing texts in the recipient\'s language', () => {
  it('texts a pt-BR payer at an English gym the receipt, failed-payment and card-expiry notices in Portuguese', async () => {
    const f = await fixture(english, 'pt-BR'), texts = createTransitionSmsNotifications(f.sms);
    await texts.receipt(f.notice());
    await texts.dunning({ ...f.notice(), actionRequired: false });
    await createCardExpirySms(f.sms).send(f.gymId, f.card.id, '2026-12-01');
    const [receipt, failed, expiry] = f.text.messages.map(message => message.body);
    expect(receipt).toMatch(/^Test Gym: Pagamento de US\$\s100,00 recebido para a fatura 7\. Obrigado\.$/);
    expect(failed).toMatch(/^Test Gym: O pagamento de US\$\s100,00 da fatura 7 falhou\. Pague: /);
    expect(expiry).toMatch(/^Test Gym: Seu cartão salvo vence antes do próximo pagamento em 1 de dezembro de 2026\. Atualize seu cartão: /);
  });
  it('texts an English payer at a Brazilian gym in English', async () => {
    const f = await fixture(brazil, 'en');
    await createTransitionSmsNotifications(f.sms).receipt(f.notice());
    expect(f.text.messages[0]!.body).toMatch(/^Test Gym: Payment of R\$\s?100\.00 received for invoice 7\. Thank you\.$/);
  });
  it('texts the household\'s billing phone in the billing address\'s language, not another covered member\'s', async () => {
    const f = await fixture(english, null);
    await make('members', f.gymId, { householdId: f.home.id, language: 'pt-BR' });
    await createTransitionSmsNotifications(f.sms).receipt(f.notice());
    expect(f.text.messages[0]!.body).toMatch(/^Test Gym: Payment of \$100\.00 received for invoice 7\. Thank you\.$/);
  });
});

describe('rendered notices', () => {
  const price = { gymName: 'Cedar Gym', planName: 'All classes', timezone: 'America/Sao_Paulo', effectiveOn: '2026-12-01', currency: 'BRL',
    amountCents: 12500, memberships: [{ name: 'Mia First', amountCents: 10000, interval: 'monthly' as const, newInterval: 'monthly' as const }] };
  it('renders the price-change notice in Portuguese with Brazilian formats', async () => {
    const mail = await withLocale(personLocale(null, { language: 'pt-BR', region: 'BR' }), () => renderPriceChangeNotice(price));
    expect(mail.subject).toBe('Mudança no preço da matrícula');
    expect(mail.text).toMatch(/Preço atual: R\$\s100,00 por mês\. Novo preço: R\$\s125,00 por mês\./);
    expect(mail.text).toContain('a partir do primeiro pagamento em 1 de dezembro de 2026 ou depois');
    expect(mail.html).toContain('lang="pt-BR"');
  });
  it('renders the price-change notice in English for an English member at a Brazilian gym', async () => {
    const mail = await withLocale(personLocale('en', { language: 'pt-BR', region: 'BR' }), () => renderPriceChangeNotice(price));
    expect(mail.subject).toBe('Membership price change');
    expect(mail.text).toContain('per month');
  });
  describe('of a cancelled lesson whose money two invoices hold', () => {
    const part = { url: 'https://gym.example.invalid/admin/billing/invoices/1', processorCents: 0, manualCents: 0, excessCents: 0, disputed: false };
    const card = [{ ...part, number: 7, processorCents: 5000 }, { ...part, number: 9, processorCents: 3000, excessCents: 1500 }];
    const cash = [{ ...part, number: 7, manualCents: 5000 }, { ...part, number: 9, manualCents: 3000 }];
    const both = [...card, { ...part, number: 11, manualCents: 1000 }, { ...part, number: 12, manualCents: 2000 }];
    const cardList = { en: '$50.00 on invoice 7 and $45.00 on invoice 9', 'pt-BR': 'US$ 50,00 na fatura 7 e US$ 45,00 na fatura 9' };
    const cashList = { en: '$50.00 on invoice 7 and $30.00 on invoice 9', 'pt-BR': 'US$ 50,00 na fatura 7 e US$ 30,00 na fatura 9' };
    it.each([
      ['cash', { kind: 'privateRefundOwed', parts: cash }, { en: [`: ${cashList.en}. Hand it back, then record each refund`], 'pt-BR': [`: ${cashList['pt-BR']}. Devolva o valor`] }],
      ['a refund the app never sent', { kind: 'privateRefundOwedStripe', parts: card }, { en: [`Refund $95.00 in your Stripe Dashboard: ${cardList.en}.`, 'The $95.00 includes $15.00'],
        'pt-BR': [`Reembolse US$ 95,00 no painel da Stripe: ${cardList['pt-BR']}.`, 'Os US$ 95,00 incluem US$ 15,00'] }],
      ['an unanswered refund', { kind: 'privateRefundOwedStripe', parts: card, unanswered: true }, { en: [`before you pay anything back: ${cardList.en}.`],
        'pt-BR': [`antes de devolver qualquer valor: ${cardList['pt-BR']}.`] }],
      ['another currency', { kind: 'privateRefundOwedStripe', parts: card, otherCurrency: true }, { en: [`recorded here as ${cardList.en}.`],
        'pt-BR': [`registrados aqui como ${cardList['pt-BR']}.`] }],
      ['card and cash on two each', { kind: 'privateRefundOwedStripe', parts: both }, { en: ['Another $30.00 was paid by cash, check or another way: $10.00 on invoice 11 and $20.00 on invoice 12.'],
        'pt-BR': ['Outros US$ 30,00 foram pagos em dinheiro, cheque ou outra forma: US$ 10,00 na fatura 11 e US$ 20,00 na fatura 12.'] }],
    ] as const)('names each with its amount, for %s', async (_name, content, expected) => {
      for (const language of ['en', 'pt-BR'] as const) {
        const mail = await withLocale(personLocale(language, { language: 'en', region: null }), () => renderBillingAlert({ ...content, student: null,
          lessonType: 'One-to-one', startsAt: new Date('2027-03-10T12:00:00Z'), currency: 'USD', timezone: 'UTC' }));
        const text = mail.text.replace(/\s+/g, ' ');
        for (const line of expected[language]) expect(text).toContain(line);
        expect(text).not.toMatch(/[{}]/);
        for (const { number } of content.parts) expect(text).toContain(`${language === 'en' ? 'Open invoice' : 'Abrir a fatura'} ${number}`);
      }
    });
  });
  it('renders the card-expiry email in Portuguese', async () => {
    const mail = await withLocale(personLocale('pt-BR', { language: 'en', region: null }), () => renderBillingAlert({
      kind: 'cardExpiry', dueOn: '2026-12-01', expiryMonth: 11, expiryYear: 2026, timezone: 'UTC', gymName: 'Cedar Gym',
      url: 'https://gym.example.invalid/l/token' }));
    expect(mail.subject).toBe('Atualize seu cartão antes do próximo pagamento');
    expect(mail.text).toContain('Seu cartão principal vence em novembro de 2026, antes da sua próxima data de cobrança em 1 de dezembro de 2026.');
    expect(mail.html).toContain('lang="pt-BR"');
  });
});

describe('householdLocaleIn', () => {
  it('prefers the members at the number, then the member at the billing address, then the gym', async () => {
    const gymId = uuidv7();
    await make('gyms', gymId, { language: 'pt-BR', region: 'BR' });
    const home = await make('households', gymId, { email: 'Payer@Example.invalid' });
    const payer = await make('members', gymId, { householdId: home.id, email: 'payer@example.invalid', language: 'en' });
    const teen = await make('members', gymId, { householdId: home.id, language: 'pt-BR' });
    const child = await make('members', gymId, { householdId: home.id });
    const read = (ids?: string[]) => scope(gymId, tx => householdLocaleIn(tx, gymId, home.id, ids));
    expect(await read()).toEqual({ language: 'en', formattingLocale: 'en-BR' });
    expect(await read([teen.id])).toEqual({ language: 'pt-BR', formattingLocale: 'pt-BR' });
    expect(await read([child.id])).toEqual({ language: 'en', formattingLocale: 'en-BR' });
    await scope(gymId, tx => tx.update(members).set({ language: null }).where(eq(members.id, payer.id)));
    expect(await read([child.id])).toEqual({ language: 'pt-BR', formattingLocale: 'pt-BR' });
  });
});
