// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { householdRecipient, householdRecipients } from './household-recipient.js';

const db = useTestDatabase(), factory = createFactories(db);
async function household(email: string | null) {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const home = await factory('households', gymId, { email });
  const recipient = (memberId?: string) => db.forGym(gymId, tx => householdRecipient(tx, gymId, home.id, memberId));
  return { gymId, home, recipient };
}

describe('household email recipient with PostgreSQL', () => {
  it('reads many households with two queries, keeping suppression household-local and foreign households hidden', async () => {
    const h = await household(' shared@example.invalid '), foreign = await household('foreign@example.invalid');
    const homes = await Promise.all(Array.from({ length: 40 }, () => factory('households', h.gymId, { email: 'shared@example.invalid' })));
    await factory('members', h.gymId, { householdId: homes[0]!.id, email: 'SHARED@example.invalid', emailOptOut: true });
    const empty = await factory('households', h.gymId, { email: '   ' });
    await db.forGym(h.gymId, async tx => {
      const select = vi.spyOn(tx, 'select');
      try {
        const found = await householdRecipients(tx, h.gymId, [h.home.id, ...homes.map(home => home.id), empty.id, foreign.home.id, h.home.id]);
        expect(select).toHaveBeenCalledTimes(2);
        expect(found.size).toBe(42);
        expect(found.get(h.home.id)).toEqual({ email: 'shared@example.invalid', suppressed: false, language: null });
        expect(found.get(homes[0]!.id)?.suppressed).toBe(true);
        expect(homes.slice(1).every(home => found.get(home.id)?.suppressed === false)).toBe(true);
        expect(found.get(empty.id)).toBeNull(); expect(found.has(foreign.home.id)).toBe(false);
        select.mockClear(); expect(await householdRecipients(tx, h.gymId, [])).toEqual(new Map());
        expect(select).not.toHaveBeenCalled();
      } finally { select.mockRestore(); }
    });
  });
  it('returns the trimmed household address, matching members case-insensitively', async () => {
    const h = await household('  Payer@Example.invalid ');
    await factory('members', h.gymId, { householdId: h.home.id, email: 'payer@example.INVALID ' });
    await factory('members', h.gymId, { householdId: h.home.id, email: 'child@example.invalid', emailOptOut: true });
    expect(await h.recipient()).toEqual({ email: 'Payer@Example.invalid', suppressed: false, language: null });
  });
  it.each([
    ['opted out', { emailOptOut: true }],
    ['undeliverable', { emailDeliverable: false }],
  ])('suppresses the address when a member at it is %s', async (_label, flags) => {
    const h = await household('payer@example.invalid');
    await factory('members', h.gymId, { householdId: h.home.id, email: 'PAYER@example.invalid', ...flags });
    expect(await h.recipient()).toEqual({ email: 'payer@example.invalid', suppressed: true, language: null });
  });
  it.each([null, '', '   '])('has no recipient without a household address (%j)', async email => {
    const h = await household(email);
    await factory('members', h.gymId, { householdId: h.home.id, email: 'payer@example.invalid' });
    expect(await h.recipient()).toBeNull();
  });
  it('also suppresses for a named member who cannot receive email, and only when named', async () => {
    const h = await household('payer@example.invalid');
    const signer = await factory('members', h.gymId, { householdId: h.home.id, email: 'signer@example.invalid', emailDeliverable: false });
    const other = await factory('members', h.gymId, { householdId: h.home.id, email: 'other@example.invalid' });
    expect(await h.recipient()).toEqual({ email: 'payer@example.invalid', suppressed: false, language: null });
    expect(await h.recipient(other.id)).toEqual({ email: 'payer@example.invalid', suppressed: false, language: null });
    expect(await h.recipient(signer.id)).toEqual({ email: 'payer@example.invalid', suppressed: true, language: null });
  });
  it("names the reader's language: the named member's, else that of the member at the household's address", async () => {
    const h = await household('payer@example.invalid');
    const child = await factory('members', h.gymId, { householdId: h.home.id, email: null, language: null });
    const kid = await factory('members', h.gymId, { householdId: h.home.id, email: null, language: 'en' });
    expect((await h.recipient())?.language).toBeNull();
    await factory('members', h.gymId, { householdId: h.home.id, email: 'Payer@example.invalid', language: 'pt-BR' });
    expect((await h.recipient())?.language).toBe('pt-BR');
    // A named member's own choice wins, including following the gym's.
    expect((await h.recipient(kid.id))?.language).toBe('en');
    expect((await h.recipient(child.id))?.language).toBeNull();
  });
  it("never reads another gym's household or members", async () => {
    const a = await household('payer@example.invalid'), b = await household('other@example.invalid');
    expect(await db.forGym(a.gymId, tx => householdRecipient(tx, a.gymId, b.home.id))).toBeNull();
    expect(await db.forGym(a.gymId, tx => householdRecipient(tx, b.gymId, b.home.id))).toBeNull();
  });
});
