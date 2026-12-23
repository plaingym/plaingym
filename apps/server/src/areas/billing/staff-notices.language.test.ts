// SPDX-License-Identifier: AGPL-3.0-only
// Billing notices and alerts to staff render in each staff reader's own language, else the gym's, with the gym's
// country for formats. A replay or a retry sends nobody a second copy.
import { describe, expect, it } from 'vitest';
import { and, eq, like } from 'drizzle-orm';
import { auditEvents, emailDeliveries, staffProfiles, uuidv7, type payments, type refunds } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { authConfig } from '../../infra/auth/config.js';
import { createAccountService } from '../../infra/auth/accounts.js';
import { DeliveryError, FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createBillingAlerts, sendAlertJob } from './alerts/index.js';
import { recordedByHandReference } from './paid-by-hand.js';
import { createTransitionNotifications } from './transitions/notifications.js';
import { snapshot } from './transitions/store.js';

const db = useTestDatabase(), make = createFactories(db), scope = db.forGym, origin = 'https://gym.example.invalid';
const accounts = createAccountService(authConfig({ AUTH_SECRET: 'staff-notice-language-test-secret-32-characters' }, false), () => db.system.db);
const english = { language: 'en', region: null }, brazil = { language: 'pt-BR', region: 'BR' };

async function fixture(gym: { language: string; region: string | null }) {
  const gymId = uuidv7(), clock = new TestClock('2026-11-16T12:00:00Z');
  await make('gyms', gymId, { name: 'Test Gym', timezone: 'UTC', memberEmailsEnabled: true, billingEnabled: true, ...gym });
  const home = await make('households', gymId, { email: 'payer@example.invalid' });
  const invoice = await make('invoices', gymId, { householdId: home.id, number: 7, status: 'paid', amountCents: 10000, currency: 'USD',
    disputeId: 'dp_language', disputeStatus: 'open' });
  const email = new FakeEmail(), settings = createGymSettingsAccessor({ scope });
  // Login addresses are unique across gyms: each fixture's live under a domain of their own, shown as example.invalid.
  const domain = `@${gymId}.example.invalid`;
  /** An owner with this address and saved language (null: none saved). */
  async function owner(address: string, language: string | null) {
    const user = await make('authUser', gymId, { email: address.replace('@example.invalid', domain) });
    await make('staffRoles', gymId, { userId: user.id, role: 'owner' });
    await make('staffProfiles', gymId, { userId: user.id, displayName: address, language });
  }
  const sent = () => email.messages.map(message => ({ to: message.to.replaceAll(domain, '@example.invalid'), subject: message.subject,
    text: message.text.replace(/\s/g, ' ') }));
  const notifications = createTransitionNotifications({ scope, clock, settings,
    staffRecipients: id => accounts.staffRecipients(id, ['owner', 'admin']), prepare: async () => ({ email, origin, gymName: 'Test Gym' }) });
  const jobs = new FakeJobs(clock);
  const alerts = createBillingAlerts({ scope, clock, jobs, settings, accounts, prepare: async () => ({ email, origin, gymName: 'Test Gym' }) });
  const generation = uuidv7(), notice = () => ({ gymId, generation, invoice: snapshot(invoice) });
  const subjects = () => Object.fromEntries(sent().map(message => [message.to, message.subject]));
  const runAlert = async (attempt = 1) => {
    const [queued] = jobs.jobs.filter(job => job.name === sendAlertJob);
    await alerts.send(queued!.payload, { jobId: queued!.id, gymId, timezone: 'UTC', attempt, clock });
  };
  const keys = (prefix: string) => scope(gymId, tx => tx.select({ key: emailDeliveries.key, state: emailDeliveries.state }).from(emailDeliveries)
    .where(like(emailDeliveries.key, `${prefix}%`)).orderBy(emailDeliveries.key));
  const audits = (action: string) => scope(gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, action))));
  return { gymId, invoice, email, owner, notifications, alerts, jobs, notice, sent, subjects, runAlert, keys, audits };
}

describe('staff transition notices', () => {
  it('sends each staff member the notice once in their own language, and one with none in the gym\'s', async () => {
    const f = await fixture(english);
    await f.owner('en@example.invalid', 'en');
    await f.owner('pt@example.invalid', 'pt-BR');
    await f.owner('none@example.invalid', null);
    await f.notifications.staffNotice(f.notice());
    await f.notifications.staffNotice(f.notice());
    expect(f.email.messages).toHaveLength(3);
    expect(f.subjects()).toEqual({ 'en@example.invalid': 'Duplicate payment for invoice 7',
      'pt@example.invalid': 'Pagamento em duplicidade na fatura 7', 'none@example.invalid': 'Duplicate payment for invoice 7' });
  });
  it('writes amounts in the reader\'s language with the gym\'s country', async () => {
    const f = await fixture(brazil);
    await f.owner('en@example.invalid', 'en');
    await f.owner('none@example.invalid', null);
    // The notice reads only the refund's ID and amount.
    const refund = { id: uuidv7(), amountCents: 2500 } as typeof refunds.$inferSelect;
    await f.notifications.staffNotice({ ...f.notice(), reason: 'refund_failed', refund });
    const text = Object.fromEntries(f.sent().map(message => [message.to, message.text]));
    expect(text['en@example.invalid']).toMatch(/^A refund of \$25\.00 for invoice 7 failed/);
    expect(text['none@example.invalid']).toMatch(/^Um reembolso de US\$ 25,00 da fatura 7 falhou/);
  });
  it.each([['class', 'The payment was for the class pack "Ten classes". Credits used: 3. Credits left: 7.', 'choose Adjust credits on the member\'s Packs tab to remove them. That takes the credits that expire first',
    'O pagamento era do pacote de aulas "Ten classes". Créditos usados: 3. Créditos restantes: 7.', 'escolha Ajustar créditos na aba Pacotes do aluno para removê-los. Isso tira primeiro os créditos que vencem antes'],
  ['private', 'The payment was for the private lesson pack "Ten classes". Lesson credits used: 3. Lesson credits left: 7.',
    'choose Remove credits on the member\'s Private lessons tab',
    'O pagamento era do pacote de aulas particulares "Ten classes". Créditos de aula usados: 3. Créditos de aula restantes: 7.',
    'escolha Remover créditos na aba Aulas particulares do aluno']] as const)(
    'names a %s pack whose payment was lost in a dispute, and where to review its credits', async (kind, en, enWhere, pt, ptWhere) => {
      const f = await fixture(english);
      await f.owner('en@example.invalid', 'en');
      await f.owner('pt@example.invalid', 'pt-BR');
      const lost = { ...f.notice(), reason: 'dispute_lost', disputeId: 'dp_language', reversedCents: 10000 } as const;
      await f.notifications.staffNotice({ ...lost, pack: { kind, name: 'Ten classes', used: 3, unused: 7 } });
      const text = Object.fromEntries(f.sent().map(message => [message.to, message.text]));
      for (const part of [en, enWhere, 'The member keeps the credits left, so review the pack.']) expect(text['en@example.invalid']).toContain(part);
      for (const part of [pt, ptWhere, 'O aluno mantém os créditos restantes, então revise o pacote.']) expect(text['pt@example.invalid']).toContain(part);
      // Without a pack the notice says nothing about credits.
      await f.notifications.staffNotice({ ...lost, disputeId: 'dp_other' });
      expect(f.sent()).toHaveLength(4);
      for (const message of f.sent().slice(2)) expect(message.text).not.toMatch(/credit|crédito/i);
    });
  it.each([['class', 'The payment was for the class pack "Ten classes". Credits used: 10. No credits are left.',
    'O pagamento era do pacote de aulas "Ten classes". Créditos usados: 10. Não resta nenhum crédito.'],
  ['private', 'The payment was for the private lesson pack "Ten classes". Lesson credits used: 10. No lesson credits are left.',
    'O pagamento era do pacote de aulas particulares "Ten classes". Créditos de aula usados: 10. Não resta nenhum crédito de aula.']] as const)(
    'says of a %s pack with no credits left only that, not how to remove them', async (kind, en, pt) => {
      const f = await fixture(english);
      await f.owner('en@example.invalid', 'en');
      await f.owner('pt@example.invalid', 'pt-BR');
      await f.notifications.staffNotice({ ...f.notice(), reason: 'dispute_lost', disputeId: 'dp_language', reversedCents: 10000,
        pack: { kind, name: 'Ten classes', used: 10, unused: 0 } });
      const text = Object.fromEntries(f.sent().map(message => [message.to, message.text.trim()]));
      expect(text['en@example.invalid']!.endsWith(en)).toBe(true);
      expect(text['pt@example.invalid']!.endsWith(pt)).toBe(true);
    });
  it('says of a cancelled lesson whose payment comes back that nothing is collected again', async () => {
    const f = await fixture(english);
    await f.owner('en@example.invalid', 'en');
    await f.owner('pt@example.invalid', 'pt-BR');
    await f.notifications.staffNotice({ ...f.notice(), reason: 'dispute_lost', disputeId: 'dp_language', reversedCents: 10000, lessonCancelled: true });
    const text = Object.fromEntries(f.sent().map(message => [message.to, message.text]));
    expect(text['en@example.invalid']).toContain('took back $100.00 of the payment for invoice 7.');
    expect(text['en@example.invalid']).toContain('The payment was for a private lesson that was cancelled and whose payment comes back, so there is nothing to collect again.');
    expect(text['en@example.invalid']).not.toContain('choose Collect again');
    expect(text['pt@example.invalid']).toContain('O pagamento era de uma aula particular que foi cancelada e cujo pagamento é devolvido, então não há nada para cobrar de novo.');
    expect(text['pt@example.invalid']).not.toContain('escolher Cobrar de novo');
  });
  it('says of a payment left to staff what to do with it, and with its lost dispute, instead of collecting again', async () => {
    const f = await fixture(english);
    await f.owner('en@example.invalid', 'en');
    await f.owner('pt@example.invalid', 'pt-BR');
    const payment = { id: uuidv7(), amountCents: 10000, accepted: false, reference: recordedByHandReference } as typeof payments.$inferSelect;
    const texts = () => Object.fromEntries(f.sent().map(message => [message.to, message.text]));
    await f.notifications.staffNotice({ ...f.notice(), payment, reason: 'paid_by_hand' });
    // Stripe may report the payment together with its refund, so the notice covers one already refunded.
    expect(texts()['en@example.invalid']).toContain('If it was refunded, or you ever refund it, also record a refund of the same amount on the payment staff recorded');
    expect(texts()['pt@example.invalid']).toContain('Se ele já foi reembolsado, ou se um dia você o reembolsar, registre também um reembolso do mesmo valor no pagamento que a equipe registrou');
    await f.notifications.staffNotice({ ...f.notice(), payment, reason: 'dispute_lost', disputeId: 'dp_language', reversedCents: 10000 });
    expect(texts()['en@example.invalid']).toContain('took back $100.00 of a Stripe payment for invoice 7.');
    expect(texts()['en@example.invalid']).not.toContain('Collect again');
    expect(texts()['en@example.invalid']).toContain('record a refund of the same amount on the payment staff recorded, without handing anything back');
    expect(texts()['pt@example.invalid']).toContain('a fatura continua paga');
    expect(texts()['pt@example.invalid']).not.toContain('Cobrar de novo');
  });
  it('retries only the reader whose message was refused, in their language', async () => {
    const f = await fixture(english);
    await f.owner('a-pt@example.invalid', 'pt-BR');
    await f.owner('b-en@example.invalid', 'en');
    f.email.respondNext(new DeliveryError('not_accepted', 'Refused'));
    await expect(f.notifications.staffNotice(f.notice())).rejects.toThrow('Refused');
    expect(f.subjects()).toEqual({ 'b-en@example.invalid': 'Duplicate payment for invoice 7' });
    await f.notifications.staffNotice(f.notice());
    expect(f.sent().map(message => [message.to, message.subject])).toEqual([['b-en@example.invalid', 'Duplicate payment for invoice 7'],
      ['a-pt@example.invalid', 'Pagamento em duplicidade na fatura 7']]);
  });
});

describe('staff billing alerts', () => {
  it('sends one message per language, each once, the gym\'s under the alert\'s plain key', async () => {
    const f = await fixture(english);
    await f.owner('en@example.invalid', 'en');
    await f.owner('pt@example.invalid', 'pt-BR');
    await f.owner('none@example.invalid', null);
    await f.alerts.publishDispute(f.gymId, f.invoice.id, 'dp_language');
    await f.runAlert();
    await f.runAlert(2);
    expect(f.sent().map(({ to, subject }) => ({ to, subject }))).toEqual([{ to: 'en@example.invalid, none@example.invalid', subject: 'Payment dispute for invoice 7' },
      { to: 'pt@example.invalid', subject: 'Contestação de pagamento da fatura 7' }]);
    expect(await f.keys('billing.alert.dispute:')).toEqual([{ key: 'billing.alert.dispute:dp_language', state: 'accepted' },
      { key: 'billing.alert.dispute:dp_language:pt-BR', state: 'accepted' }]);
    expect(await f.audits('billing.alert.dispute.sent')).toHaveLength(1);
  });
  it('keeps one message under the plain key when no staff member reads another language', async () => {
    const f = await fixture(brazil);
    await f.owner('pt@example.invalid', 'pt-BR');
    await f.owner('none@example.invalid', null);
    await f.alerts.publishDispute(f.gymId, f.invoice.id, 'dp_language');
    expect(f.jobs.jobs[0]!.payload).toEqual({ kind: 'dispute', invoiceId: f.invoice.id, disputeId: 'dp_language' });
    await f.runAlert();
    expect(f.sent().map(message => [message.to, message.subject])).toEqual([
      ['none@example.invalid, pt@example.invalid', 'Contestação de pagamento da fatura 7']]);
    expect(await f.keys('billing.alert.dispute:')).toEqual([{ key: 'billing.alert.dispute:dp_language', state: 'accepted' }]);
  });
  it('retries only the language whose message was refused, grouped as when it was queued', async () => {
    const f = await fixture(english);
    await f.owner('en@example.invalid', 'en');
    await f.owner('pt@example.invalid', 'pt-BR');
    await f.alerts.publishDispute(f.gymId, f.invoice.id, 'dp_language');
    f.email.respondNext(new DeliveryError('not_accepted', 'Refused'));
    await expect(f.runAlert()).rejects.toThrow('Refused');
    expect(f.sent().map(message => message.to)).toEqual(['pt@example.invalid']);
    expect(await f.audits('billing.alert.dispute.sent')).toHaveLength(0);
    // A language saved after the alert was queued doesn't regroup it: the reader keeps the message they already have.
    await scope(f.gymId, tx => tx.update(staffProfiles).set({ language: 'en' }).where(eq(staffProfiles.displayName, 'pt@example.invalid')));
    await f.runAlert(2);
    expect(f.sent().map(message => [message.to, message.subject])).toEqual([
      ['pt@example.invalid', 'Contestação de pagamento da fatura 7'], ['en@example.invalid', 'Payment dispute for invoice 7']]);
    expect(await f.audits('billing.alert.dispute.sent')).toHaveLength(1);
  });
});
