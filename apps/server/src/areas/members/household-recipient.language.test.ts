// SPDX-License-Identifier: AGPL-3.0-only
// One language for a household's notices: every reader chooses among the members at one address by the same rule.
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { members as membersTable, uuidv7 } from '@plaingym/db';
import { addDays, latestBirthDateForAge, localDate } from '@plaingym/shared/time';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createSignInRecipientReader } from '../../infra/auth/recipient-locale.js';
import { householdLocaleIn } from '../billing/recipient-locale.js';
import { readMemberNoticeEmails } from '../bookings/bookings.recipients.js';
import { recipientLocale } from '../links/recipient-locale.js';
import { addressLanguage, householdRecipient } from './household-recipient.js';
import { emailReaders, readReaderLanguages } from './reader-language.js';

const db = useTestDatabase(), factory = createFactories(db);

describe('addressLanguage', () => {
  const reader = (language: string | null, payer = false) => ({ language, payer });
  it('lets a payer at the address decide, their own choice or the gym’s', () => {
    expect(addressLanguage([reader('pt-BR'), reader('en', true)])).toBe('en');
    expect(addressLanguage([reader('pt-BR'), reader(null, true)])).toBeNull();
  });
  it('without a payer there, uses a language only when every member at the address has it', () => {
    expect(addressLanguage([reader('pt-BR'), reader('pt-BR')])).toBe('pt-BR');
    expect(addressLanguage([reader('pt-BR'), reader(null)])).toBeNull();
    expect(addressLanguage([reader('pt-BR'), reader('en')])).toBeNull();
    expect(addressLanguage([reader('pt-BR')])).toBe('pt-BR');
    expect(addressLanguage([])).toBeNull();
  });
  it('has several payers at one address agree', () => {
    expect(addressLanguage([reader('en', true), reader('pt-BR', true)])).toBeNull();
    expect(addressLanguage([reader('en', true), reader('en', true), reader('pt-BR')])).toBe('en');
  });
});

/** An English gym's household whose billing address the parent and the teen share. */
async function family(parentLanguage: string | null, teenLanguage: string | null, shared?: string) {
  const gymId = uuidv7();
  // A login's address is unique install-wide, so each household has its own.
  const address = shared ?? `family-${gymId}@example.invalid`;
  await factory('gyms', gymId, { language: 'en', region: null });
  const home = await factory('households', gymId, { email: address });
  // The teen has the lower ID but joined later: an order by ID and one by join date disagree on who comes first.
  const teen = await factory('members', gymId, { householdId: home.id, email: address.toUpperCase(),
    language: teenLanguage, createdAt: new Date('2026-11-02T00:00:00Z') });
  const parent = await factory('members', gymId, { householdId: home.id, email: address, language: parentLanguage,
    createdAt: new Date('2026-11-01T00:00:00Z') });
  const payer = async () => {
    const user = await factory('authUser', gymId);
    await factory('householdUsers', gymId, { householdId: home.id, userId: user.id, scope: 'payer', memberId: parent.id });
  };
  /** A payer login that signs in with the household's address, linked to a member or, as `/join` leaves it, to none. */
  const login = async (memberId: string | null = null, householdId: string = home.id, userId?: string) => {
    const id = userId ?? (await factory('authUser', gymId, { email: address })).id;
    await factory('householdUsers', gymId, { householdId, userId: id, scope: 'payer', memberId });
    return id;
  };
  /** The language of the household's billing email, its signed link, its other notices and an announcement to it. */
  const languages = () => db.forGym(gymId, async tx => ({
    billing: (await householdLocaleIn(tx, gymId, home.id)).language,
    link: (await recipientLocale(tx, gymId, home.id)).language,
    notice: (await householdRecipient(tx, gymId, home.id))?.language ?? null,
    announcement: (await readReaderLanguages(tx, gymId, [{ memberIds: [teen.id, parent.id], address }]))[0] ?? null,
  }));
  return { gymId, address, home, teen, parent, payer, login, languages };
}
const every = (billing: string, notice: string | null) => ({ billing, link: billing, notice, announcement: notice });
/** The birth date of someone who turns `age` today (UTC, the gym's timezone), read when called. */
const born = (age: number) => latestBirthDateForAge(age, localDate(new Date(), 'UTC'));
type Household = Awaited<ReturnType<typeof family>>;
const update = (f: Household, id: string, values: Partial<typeof membersTable.$inferInsert>) =>
  db.forGym(f.gymId, tx => tx.update(membersTable).set(values).where(eq(membersTable.id, id)));
const ages = async (f: Household, parent: number | null, teen: number) => {
  if (parent !== null) await update(f, f.parent.id, { dateOfBirth: born(parent) });
  await update(f, f.teen.id, { dateOfBirth: born(teen) });
};
const recipientFor = createSignInRecipientReader(() => db.system.db);
/** An announcement to both, the teen's class notice, a sign-in link to the address, and a text to a phone both share. */
async function memberMail(f: Household) {
  const read = await db.forGym(f.gymId, async tx => {
    const memberIds = [f.teen.id, f.parent.id];
    const [announcement, text] = await readReaderLanguages(tx, f.gymId, [{ memberIds, address: f.address }, { memberIds }]);
    const [notice] = await readMemberNoticeEmails(tx, f.gymId, [f.teen.id]);
    return { announcement: announcement ?? null, classNotice: notice!.language, text: text ?? null };
  });
  return { ...read, signIn: (await recipientFor(f.gymId, f.address)).locale.language };
}

describe('one language for a household address', () => {
  it('gives two members at one address who differ one language in a billing email and a signed link', async () => {
    const f = await family('en', 'pt-BR');
    expect(await f.languages()).toEqual(every('en', null));
    await f.payer();
    expect(await f.languages()).toEqual(every('en', 'en'));
  });
  it('lets the payer’s language decide over a teen’s', async () => {
    const f = await family('pt-BR', 'en');
    await f.payer();
    expect(await f.languages()).toEqual(every('pt-BR', 'pt-BR'));
  });
  it('writes in English for a payer with no language and a teen with pt-BR at an English gym', async () => {
    const f = await family(null, 'pt-BR');
    expect(await f.languages()).toEqual(every('en', null));
    await f.payer();
    expect(await f.languages()).toEqual(every('en', null));
  });
  it('counts the language a payer’s lead chose when they have none of their own', async () => {
    const f = await family(null, 'en');
    await f.payer();
    await factory('leads', f.gymId, { memberId: f.parent.id, language: 'pt-BR' });
    expect(await f.languages()).toEqual(every('pt-BR', 'pt-BR'));
  });
  it('uses a language every member at the address has, with no payer', async () => {
    const f = await family('pt-BR', 'pt-BR');
    expect(await f.languages()).toEqual(every('pt-BR', 'pt-BR'));
  });
  it('keeps a household with one member at its address in that member’s language', async () => {
    const f = await family('pt-BR', null);
    await update(f, f.teen.id, { email: null });
    const found = await f.languages();
    expect([found.billing, found.link, found.notice]).toEqual(['pt-BR', 'pt-BR', 'pt-BR']);
  });
  it('reads only the household’s own members, never another household’s at the same address', async () => {
    const f = await family(null, null);
    const neighbour = await factory('households', f.gymId, { email: f.address });
    const other = await factory('members', f.gymId, { householdId: neighbour.id, email: f.address, language: 'pt-BR' });
    const user = await factory('authUser', f.gymId);
    await factory('householdUsers', f.gymId, { householdId: neighbour.id, userId: user.id, scope: 'payer', memberId: other.id });
    expect(await f.languages()).toEqual(every('en', null));
    // A named member of another household is never read for this one.
    expect(await db.forGym(f.gymId, async tx => (await recipientLocale(tx, f.gymId, f.home.id, other.id)).language)).toBe('en');
  });
  describe('with a payer login no member is linked to', () => {
    const decided = (language: string) => every(language, language);
    /** A payer login `/join` and onboarding create: its household, no member. */
    const unlinkedPayer = async (gymId: string, householdId: string) => {
      const user = await factory('authUser', gymId);
      await factory('householdUsers', gymId, { householdId, userId: user.id, scope: 'payer', memberId: null });
    };
    it('lets the one adult at the address decide over a teen, in every email the household gets there', async () => {
      const f = await family('pt-BR', 'en');
      await update(f, f.parent.id, { dateOfBirth: born(41) });
      await update(f, f.teen.id, { dateOfBirth: born(15) });
      expect(await f.languages()).toEqual(every('en', null));
      await unlinkedPayer(f.gymId, f.home.id);
      expect(await f.languages()).toEqual(decided('pt-BR'));
    });
    it('counts a member with no date of birth as the adult', async () => {
      const f = await family('pt-BR', 'en');
      await update(f, f.teen.id, { dateOfBirth: born(15) });
      await unlinkedPayer(f.gymId, f.home.id);
      expect(await f.languages()).toEqual(decided('pt-BR'));
    });
    it('counts 18 today in the gym’s timezone as an adult, and a day short of it as not', async () => {
      const f = await family('pt-BR', 'en');
      await unlinkedPayer(f.gymId, f.home.id);
      await update(f, f.parent.id, { dateOfBirth: born(18) });
      await update(f, f.teen.id, { dateOfBirth: addDays(born(18), 1) });
      expect(await f.languages()).toEqual(decided('pt-BR'));
      await update(f, f.parent.id, { dateOfBirth: addDays(born(18), 1) });
      await update(f, f.teen.id, { dateOfBirth: born(18) });
      expect(await f.languages()).toEqual(decided('en'));
    });
    it('keeps the every-member rule with two adults at the address', async () => {
      const f = await family('pt-BR', 'en');
      await update(f, f.parent.id, { dateOfBirth: born(41) });
      await update(f, f.teen.id, { dateOfBirth: born(39) });
      await unlinkedPayer(f.gymId, f.home.id);
      expect(await f.languages()).toEqual(every('en', null));
    });
    it('keeps the every-member rule with no adult at the address', async () => {
      const f = await family('pt-BR', 'en');
      await update(f, f.parent.id, { dateOfBirth: born(16) });
      await update(f, f.teen.id, { dateOfBirth: born(15) });
      await unlinkedPayer(f.gymId, f.home.id);
      expect(await f.languages()).toEqual(every('en', null));
    });
    it('keeps the every-member rule when the household has no payer login', async () => {
      const f = await family('pt-BR', 'en');
      await update(f, f.parent.id, { dateOfBirth: born(41) });
      await update(f, f.teen.id, { dateOfBirth: born(15) });
      expect(await f.languages()).toEqual(every('en', null));
    });
    it('leaves out an erased adult', async () => {
      const f = await family('pt-BR', 'en');
      await update(f, f.parent.id, { dateOfBirth: born(41), anonymizedAt: new Date() });
      await update(f, f.teen.id, { dateOfBirth: born(15) });
      await unlinkedPayer(f.gymId, f.home.id);
      expect(await f.languages()).toEqual(every('en', 'en'));
    });
    it('lets a linked payer decide over the adult', async () => {
      const f = await family('pt-BR', 'en');
      await update(f, f.parent.id, { dateOfBirth: born(41) });
      await update(f, f.teen.id, { dateOfBirth: born(15) });
      await unlinkedPayer(f.gymId, f.home.id);
      expect((await f.languages()).notice).toBe('pt-BR');
      const user = await factory('authUser', f.gymId);
      await factory('householdUsers', f.gymId, { householdId: f.home.id, userId: user.id, scope: 'payer', memberId: f.teen.id });
      expect((await f.languages()).notice).toBe('en');
    });
    it('never counts another household’s payer login', async () => {
      const f = await family('pt-BR', 'en');
      await update(f, f.parent.id, { dateOfBirth: born(41) });
      await update(f, f.teen.id, { dateOfBirth: born(15) });
      const neighbour = await factory('households', f.gymId, { email: 'next-door@example.invalid' });
      await unlinkedPayer(f.gymId, neighbour.id);
      expect(await f.languages()).toEqual(every('en', null));
    });
  });
  it('writes a billing text in the language of the first of its members with one, in the given order', async () => {
    const f = await family('en', 'pt-BR');
    await f.payer();
    const read = (ids: string[]) => db.forGym(f.gymId, async tx => (await householdLocaleIn(tx, f.gymId, f.home.id, ids)).language);
    expect(await read([f.teen.id, f.parent.id])).toBe('pt-BR');
    expect(await read([f.parent.id, f.teen.id])).toBe('en');
  });
});

describe('mail members get at their household’s billing address', () => {
  const all = (language: string) => ({ announcement: language, classNotice: language, signIn: language });

  it('follows the one adult over a teen, in an announcement, a class notice and a sign-in link', async () => {
    const f = await family('pt-BR', 'en');
    await ages(f, 41, 15);
    expect(await memberMail(f)).toEqual({ announcement: null, classNotice: 'en', signIn: 'en', text: null });
    await f.login();
    // A text to a shared phone keeps its own rule.
    expect(await memberMail(f)).toEqual({ ...all('pt-BR'), text: null });
    // One class notice for the teen at that address and a child billed there.
    const child = await factory('members', f.gymId, { householdId: f.home.id, email: null, dateOfBirth: born(9) });
    expect(await db.forGym(f.gymId, async tx => {
      const notices = await readMemberNoticeEmails(tx, f.gymId, [f.teen.id, child.id]);
      expect(notices).toHaveLength(2);
      return (await readReaderLanguages(tx, f.gymId, [emailReaders(notices)]))[0];
    })).toBe('pt-BR');
  });
  it('uses the gym’s language when the one adult chose none, whatever the teen chose', async () => {
    const f = await family(null, 'pt-BR');
    await ages(f, 41, 15);
    await f.login();
    expect(await memberMail(f)).toEqual({ announcement: null, classNotice: null, signIn: 'en', text: null });
  });
  it('counts a member with no date of birth as the one adult', async () => {
    const f = await family('pt-BR', 'en');
    await ages(f, null, 15);
    await f.login();
    expect(await memberMail(f)).toMatchObject(all('pt-BR'));
  });
  it('follows a payer login linked to the one adult', async () => {
    const f = await family('pt-BR', 'en');
    await ages(f, 41, 15);
    await f.login(f.parent.id);
    expect(await memberMail(f)).toMatchObject(all('pt-BR'));
  });
  it('keeps each rule with two adults at the address', async () => {
    const f = await family('pt-BR', 'en');
    await ages(f, 41, 39);
    await f.login();
    expect(await memberMail(f)).toEqual({ announcement: null, classNotice: 'en', signIn: 'en', text: null });
    await f.payer();
    expect(await memberMail(f)).toMatchObject({ announcement: 'pt-BR', classNotice: 'en', signIn: 'pt-BR' });
  });
  it('keeps a member’s own address in their own language', async () => {
    const f = await family('pt-BR', 'en'), own = `own-${f.gymId}@example.invalid`;
    await ages(f, 41, 15);
    await f.login();
    await update(f, f.teen.id, { email: own });
    expect(await db.forGym(f.gymId, async tx => ({
      announcement: (await readReaderLanguages(tx, f.gymId, [{ memberIds: [f.teen.id], address: own }]))[0],
      classNotice: (await readMemberNoticeEmails(tx, f.gymId, [f.teen.id]))[0]!.language,
    }))).toEqual({ announcement: 'en', classNotice: 'en' });
    expect((await recipientFor(f.gymId, own)).locale.language).toBe('en');
  });
  it('never takes a language from another household at an address two households share', async () => {
    const f = await family('pt-BR', 'en');
    await ages(f, 41, 15);
    const userId = await f.login();
    const neighbour = await factory('households', f.gymId, { email: f.address });
    const other = await factory('members', f.gymId, { householdId: neighbour.id, email: f.address, language: 'en' });
    const second = await factory('authUser', f.gymId);
    await f.login(other.id, neighbour.id, second.id);
    // The announcement reaches both households, so it keeps its rule (the neighbour's payer is at the address), and so
    // does the teen's class notice. The sign-in link reads only the login's own household.
    expect(await db.forGym(f.gymId, async tx => (await readReaderLanguages(tx, f.gymId,
      [{ memberIds: [f.teen.id, f.parent.id, other.id], address: f.address }]))[0])).toBe('en');
    expect(await memberMail(f)).toMatchObject({ classNotice: 'en', signIn: 'pt-BR' });
    // A login that pays for both has no one household, so every member at the address is read as before.
    await f.login(null, neighbour.id, userId);
    expect((await recipientFor(f.gymId, f.address)).locale.language).toBe('en');
  });
  it('keeps each gym’s household at the same address apart', async () => {
    const f = await family('en', 'pt-BR');
    await ages(f, 41, 15);
    await f.login();
    const elsewhere = await family('pt-BR', 'pt-BR', f.address);
    expect(await memberMail(f)).toMatchObject(all('en'));
    expect(await memberMail(elsewhere)).toMatchObject(all('pt-BR'));
  });
});
