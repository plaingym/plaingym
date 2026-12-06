// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createContextTranslator, personLocale, withLocale } from '../../core/language.js';
import { householdRecipient } from './household-recipient.js';
import { createMembersService } from './members.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-04T16:00:00Z');
const members = createMembersService({ scope: db.forGym, clock });
const text = createContextTranslator();
async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const staffUser = await factory('authUser', gymId);
  const household = await factory('households', gymId, { email: 'home@example.invalid' });
  const member = await factory('members', gymId, { householdId: household.id, email: 'home@example.invalid' });
  return { gymId, household, member, actor: { gymId, actor: { kind: 'user' as const, userId: staffUser.id } } };
}

describe('a member\'s language set by staff', () => {
  it('is read back with the member, audited, and the member\'s next email renders in it', async () => {
    const g = await gym();
    expect((await members.getMember(g.gymId, g.member.id)).language).toBeNull();
    const saved = await members.updateMember(g.actor, g.member.id, { language: 'pt-BR', revision: g.member.revision });
    expect(saved).toMatchObject({ language: 'pt-BR', revision: g.member.revision + 1 });
    expect((await members.getMember(g.gymId, g.member.id)).language).toBe('pt-BR');
    const audits = await db.forGym(g.gymId, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, 'member.language_changed'), eq(auditEvents.targetId, g.member.id))));
    expect(audits.map(row => [row.actorUserId, row.before, row.after])).toEqual([[g.actor.actor.userId, null, { changeSource: 'staff' }]]);
    // An email to the household is addressed to its reader, who now reads Portuguese at an English gym.
    const recipient = await db.forGym(g.gymId, tx => householdRecipient(tx, g.gymId, g.household.id, g.member.id));
    const locale = personLocale(recipient?.language, { language: 'en' });
    expect(locale).toEqual({ language: 'pt-BR', formattingLocale: 'pt-BR' });
    expect(withLocale(locale, () => text('shell/shell:signOut'))).toBe('Sair');
    // Back to the gym's language: English again.
    await members.updateMember(g.actor, g.member.id, { language: null, revision: saved.revision });
    const after = await db.forGym(g.gymId, tx => householdRecipient(tx, g.gymId, g.household.id, g.member.id));
    expect(withLocale(personLocale(after?.language, { language: 'en' }), () => text('shell/shell:signOut'))).toBe('Sign out');
  });

  it('accepts only a shipped language, and never reaches another gym\'s member', async () => {
    const g = await gym(), other = await gym();
    await expect(members.updateMember(g.actor, g.member.id, { language: 'xx-YY' as 'en', revision: g.member.revision })).rejects.toThrow();
    await expect(members.updateMember(g.actor, other.member.id, { language: 'pt-BR', revision: other.member.revision })).rejects.toMatchObject({ code: 'not_found' });
    expect((await members.getMember(g.gymId, g.member.id)).language).toBeNull();
    expect((await members.getMember(other.gymId, other.member.id)).language).toBeNull();
  });
});

describe('the language a converted lead chose', () => {
  it('reads with the member, only in their own gym, beside a saved one too', async () => {
    const g = await gym(), other = await gym();
    expect((await members.getMember(g.gymId, g.member.id)).leadLanguage).toBeNull();
    await factory('leads', g.gymId, { memberId: g.member.id, language: 'pt-BR' });
    expect(await members.getMember(g.gymId, g.member.id)).toMatchObject({ language: null, leadLanguage: 'pt-BR' });
    // Another gym's member is no different, and the other gym's read never meets this gym's lead.
    expect((await members.getMember(other.gymId, other.member.id)).leadLanguage).toBeNull();
    await expect(members.getMember(other.gymId, g.member.id)).rejects.toMatchObject({ code: 'not_found' });
    // A saved language is the one notices use, but clearing it goes back to the lead's, so the gym default option names it.
    await members.updateMember(g.actor, g.member.id, { language: 'en', revision: g.member.revision });
    expect(await members.getMember(g.gymId, g.member.id)).toMatchObject({ language: 'en', leadLanguage: 'pt-BR' });
  });
});
