// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { emailDeliveries, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '../../../../../packages/db/src/testing/database.js';
import { createFactories } from '../../../../../packages/db/src/testing/factories.js';
import { TestClock } from '../../core/clock.js';
import { personLocale, withLocale } from '../../core/language.js';
import { createEmailDeliveries, DeliveryError, FakeEmail, type SmtpConfig } from '../email/index.js';
import { createAuthEmailSender } from './delivery.js';
import { createSignInRecipientReader } from './recipient-locale.js';

const database = useTestDatabase(), factory = createFactories(database);
const gymId = uuidv7(), brazilian = uuidv7(), clock = new TestClock('2026-11-06T12:00:00Z');
const config: SmtpConfig = { host: 'smtp.example.test', port: 587, security: 'starttls', from: 'desk@example.test' };
const deliveries = createEmailDeliveries({ scope: database.forGym, clock });
const recipients = createSignInRecipientReader(() => database.system.db);
function sender() {
  const email = new FakeEmail();
  return { email, send: createAuthEmailSender(async () => config, deliveries, () => email, recipients) };
}
const link = () => `https://gym.example.test/api/auth/magic-link/verify?token=${uuidv7()}`;
beforeAll(async () => {
  await factory('gyms', gymId);
  await factory('gyms', brazilian, { language: 'pt-BR', region: 'BR' });
});
const portuguese = { subject: 'Seu link de acesso', description: 'Use este link para entrar.' };
const english = { subject: 'Your sign-in link', description: 'Use this link to sign in.' };
/** A member with a portal login of their own, as an accepted invitation leaves them. */
async function portalMember(gym: string, language: string | null) {
  const address = `${uuidv7()}@example.test`;
  const user = await factory('authUser', gym, { email: address });
  const member = await factory('members', gym, { email: `other-${address}`, language });
  await factory('householdUsers', gym, { householdId: member.householdId, userId: user.id, scope: 'payer', memberId: member.id });
  return address;
}
async function sentTo(gym: string, address: string) {
  const { email, send } = sender();
  await send({ email: address, url: link(), gymId: gym });
  return email.messages[0]!;
}

describe('login link email', () => {
  it('sends one link once, and a new login link again', async () => {
    const { email, send } = sender(), url = link();
    await send({ email: 'coach@example.test', url, gymId });
    await send({ email: 'coach@example.test', url, gymId });
    expect(email.messages).toHaveLength(1);
    await send({ email: 'coach@example.test', url: link(), gymId });
    expect(email.messages).toHaveLength(2);
  });
  it('retries a refused send of the same link and never one that may have been accepted', async () => {
    const { email, send } = sender(), url = link(), uncertain = link();
    email.respondNext(new DeliveryError('not_accepted', 'Connection failed'));
    await expect(send({ email: 'coach@example.test', url, gymId })).rejects.toThrow('Connection failed');
    await send({ email: 'coach@example.test', url, gymId });
    expect(email.messages).toHaveLength(1);
    email.respondNext(new DeliveryError('unknown', 'Reply lost'));
    await expect(send({ email: 'coach@example.test', url: uncertain, gymId })).rejects.toThrow('Reply lost');
    await send({ email: 'coach@example.test', url: uncertain, gymId });
    expect(email.messages).toHaveLength(1);
  });
  it('reports a suppressed send, as the login form did before, and retries it', async () => {
    const { email, send } = sender(), url = link();
    email.respondNext({ status: 'suppressed', reason: 'disabled' });
    await expect(send({ email: 'coach@example.test', url, gymId })).rejects.toThrow('Login email was not delivered');
    await send({ email: 'coach@example.test', url, gymId });
    expect(email.messages).toHaveLength(1);
  });
  it('keeps the credential and the address out of the kept key', async () => {
    const { send } = sender(), token = uuidv7();
    await send({ email: 'private@example.test', url: `https://gym.example.test/verify?token=${token}`, gymId });
    const stored = JSON.stringify(await database.forGym(gymId, tx => tx.select().from(emailDeliveries)));
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('private@example.test');
  });
  it('fails without SMTP before reserving anything', async () => {
    const before = (await database.forGym(gymId, tx => tx.select().from(emailDeliveries))).length;
    const send = createAuthEmailSender(async () => null, deliveries);
    await expect(send({ email: 'coach@example.test', url: link(), gymId })).rejects.toThrow('Login email is not configured');
    expect(await database.forGym(gymId, tx => tx.select().from(emailDeliveries))).toHaveLength(before);
  });
});

describe('login link language', () => {
  it('writes a portal member’s link in their own language, whatever the gym’s', async () => {
    const inEnglishGym = await sentTo(gymId, await portalMember(gymId, 'pt-BR'));
    expect(inEnglishGym.subject).toBe(portuguese.subject);
    expect(inEnglishGym.text).toContain(portuguese.description);
    expect(inEnglishGym.html).toContain('lang="pt-BR"');
    const inBrazilianGym = await sentTo(brazilian, await portalMember(brazilian, 'en'));
    expect(inBrazilianGym.subject).toBe(english.subject);
    expect(inBrazilianGym.text).toContain(english.description);
    expect(inBrazilianGym.html).toContain('lang="en"');
  });
  it('reads the language of a member who has no login yet from their address', async () => {
    const address = `${uuidv7()}@example.test`;
    await factory('members', gymId, { email: address.toUpperCase(), language: 'pt-BR' });
    expect((await sentTo(gymId, address)).subject).toBe(portuguese.subject);
  });
  it('writes the link to a household’s billing address in its one adult’s language, from the login’s own household', async () => {
    const address = `${uuidv7()}@example.test`;
    const user = await factory('authUser', gymId, { email: address });
    const home = await factory('households', gymId, { email: address.toUpperCase() });
    await factory('householdUsers', gymId, { householdId: home.id, userId: user.id, scope: 'payer', memberId: null });
    await factory('members', gymId, { householdId: home.id, email: address, language: 'pt-BR', dateOfBirth: '1985-01-01' });
    await factory('members', gymId, { householdId: home.id, email: address, language: 'en', dateOfBirth: '2015-01-01' });
    // Another household's member at the same address, who would outvote them.
    await factory('members', gymId, { email: address, language: 'en' });
    expect((await sentTo(gymId, address)).subject).toBe(portuguese.subject);
    // The same address at another gym, where this login has no household, is read by that gym's members alone.
    await factory('members', brazilian, { email: address, language: 'en' });
    expect((await sentTo(brazilian, address)).subject).toBe(english.subject);
  });
  it('runs the same queries for an unknown address as for a household’s whose members’ ages decide', async () => {
    const address = `${uuidv7()}@example.test`;
    const user = await factory('authUser', gymId, { email: address });
    const home = await factory('households', gymId, { email: address });
    await factory('householdUsers', gymId, { householdId: home.id, userId: user.id, scope: 'payer', memberId: null });
    await factory('members', gymId, { householdId: home.id, email: address, language: 'pt-BR', dateOfBirth: '1985-01-01' });
    const queries = async (email: string) => {
      const run: string[] = [], { options } = database.system.sql, before = options.debug;
      options.debug = (_connection, query) => { run.push(query); };
      try { return { run, language: (await recipients(gymId, email)).locale.language }; } finally { options.debug = before; }
    };
    const known = await queries(address), unknown = await queries(`${uuidv7()}@example.test`);
    expect([known.language, unknown.language]).toEqual(['pt-BR', 'en']);
    expect(known.run.length).toBeGreaterThan(5);
    expect(unknown.run).toEqual(known.run);
  });
  it('writes the gym’s language when the person has none of their own, never the asking request’s', async () => {
    const address = await portalMember(gymId, null);
    expect((await sentTo(gymId, address)).subject).toBe(english.subject);
    const asked = await withLocale(personLocale('pt-BR', { language: 'en', region: null }), () => sentTo(gymId, address));
    expect(asked.subject).toBe(english.subject);
    const visitor = `${uuidv7()}@example.test`;
    expect((await sentTo(brazilian, visitor)).subject).toBe(portuguese.subject);
    expect((await sentTo(brazilian, await portalMember(brazilian, null))).subject).toBe(portuguese.subject);
    // A member with their own language keeps it, whatever the asking request shows.
    const own = await portalMember(gymId, 'en');
    expect((await withLocale(personLocale('pt-BR', { language: 'en', region: null }), () => sentTo(gymId, own))).subject)
      .toBe(english.subject);
  });
  it('never takes another gym’s member for the address', async () => {
    const address = `${uuidv7()}@example.test`;
    await factory('members', brazilian, { email: address, language: 'pt-BR' });
    expect((await sentTo(gymId, address)).subject).toBe(english.subject);
  });
  it('sends staff the staff link, in their gym’s language or their own', async () => {
    const user = await factory('authUser', brazilian, { email: `${uuidv7()}@example.test` });
    await factory('staffRoles', brazilian, { userId: user.id });
    expect(await recipients(brazilian, user.email)).toMatchObject({ staff: true, locale: { language: 'pt-BR' } });
    await factory('staffProfiles', brazilian, { userId: user.id, language: 'en' });
    expect(await recipients(brazilian, user.email)).toMatchObject({ staff: true, locale: { language: 'en' } });
    const toStaff = await sentTo(brazilian, user.email);
    expect(toStaff.subject).toBe(english.subject);
    // The staff link is a short document of its own; the portal's is a block.
    expect(toStaff.html).toContain('<html lang="en"><body>');
  });
});
