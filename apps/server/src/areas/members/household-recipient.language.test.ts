// SPDX-License-Identifier: AGPL-3.0-only
// One language for a household's notices: every reader chooses among the members at one address by the same rule.
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { members as membersTable, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { householdLocaleIn } from '../billing/recipient-locale.js';
import { recipientLocale } from '../links/recipient-locale.js';
import { addressLanguage, householdRecipient } from './household-recipient.js';
import { readReaderLanguages } from './reader-language.js';

const db = useTestDatabase(), factory = createFactories(db);
const address = 'family@example.invalid';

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
async function family(parentLanguage: string | null, teenLanguage: string | null) {
  const gymId = uuidv7();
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
  /** The language of the household's billing email, its signed link, its other notices and an announcement to it. */
  const languages = () => db.forGym(gymId, async tx => ({
    billing: (await householdLocaleIn(tx, gymId, home.id)).language,
    link: (await recipientLocale(tx, gymId, home.id)).language,
    notice: (await householdRecipient(tx, gymId, home.id))?.language ?? null,
    announcement: (await readReaderLanguages(tx, gymId, [{ memberIds: [teen.id, parent.id] }]))[0] ?? null,
  }));
  return { gymId, home, teen, parent, payer, languages };
}
const every = (billing: string, notice: string | null) => ({ billing, link: billing, notice, announcement: notice });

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
    await db.forGym(f.gymId, tx => tx.update(membersTable).set({ email: null }).where(eq(membersTable.id, f.teen.id)));
    const found = await f.languages();
    expect([found.billing, found.link, found.notice]).toEqual(['pt-BR', 'pt-BR', 'pt-BR']);
  });
  it('reads only the household’s own members, never another household’s at the same address', async () => {
    const f = await family(null, null);
    const neighbour = await factory('households', f.gymId, { email: address });
    const other = await factory('members', f.gymId, { householdId: neighbour.id, email: address, language: 'pt-BR' });
    const user = await factory('authUser', f.gymId);
    await factory('householdUsers', f.gymId, { householdId: neighbour.id, userId: user.id, scope: 'payer', memberId: other.id });
    expect(await f.languages()).toEqual(every('en', null));
    // A named member of another household is never read for this one.
    expect(await db.forGym(f.gymId, async tx => (await recipientLocale(tx, f.gymId, f.home.id, other.id)).language)).toBe('en');
  });
  it('writes a billing text in the language of the first of its members with one, in the given order', async () => {
    const f = await family('en', 'pt-BR');
    await f.payer();
    const read = (ids: string[]) => db.forGym(f.gymId, async tx => (await householdLocaleIn(tx, f.gymId, f.home.id, ids)).language);
    expect(await read([f.teen.id, f.parent.id])).toBe('pt-BR');
    expect(await read([f.parent.id, f.teen.id])).toBe('en');
  });
});
