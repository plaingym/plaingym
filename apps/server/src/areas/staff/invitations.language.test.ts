// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports -- Initialize the real database pools for the invitation services.
import { closeDatabase, initializeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { locales } from '@plaingym/shared/locales';
import { TestClock } from '../../core/clock.js';
import { authConfig } from '../../infra/auth/config.js';
import { FakeEmail } from '../../infra/email/index.js';
import { createPortalInvitationService } from '../members/household-users.invitations.js';
import { createStaffInvitationService } from './profiles.invitations.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-11-06T12:00:00Z');
const config = authConfig({ AUTH_SECRET: 'invitation-language-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on' }, false);
const origin = 'https://gym.example.test';
beforeAll(() => initializeDatabase(db.appUrl));
afterAll(() => closeDatabase());

/** A gym whose language is Portuguese. */
async function fixture() {
  const gymId = uuidv7(), fake = new FakeEmail();
  await factory('gyms', gymId, { language: 'pt-BR' });
  const owner = await factory('staffRoles', gymId, { role: 'owner' });
  return { gymId, fake, owner };
}

it('writes a staff invitation in the invitee\'s own language, else the gym\'s', async () => {
  const f = await fixture();
  const staff = createStaffInvitationService({ config, database: () => db.system.db, scope: db.forGym,
    smtpConfigured: async () => true, mailer: async () => f.fake });
  const invite = (email: string) => staff.inviteStaff({ gymId: f.gymId, actorUserId: f.owner.userId, clock },
    { email, role: 'coach', delivery: 'email', sendGeneration: uuidv7() }, origin);
  await invite(`${uuidv7()}@example.test`);
  // A former coach who reads English: their profile outlives the role.
  const returning = await factory('authUser', f.gymId, { email: `${uuidv7()}@example.test` });
  await factory('staffProfiles', f.gymId, { userId: returning.id, language: 'en' });
  await invite(returning.email);
  const portuguese = locales['pt-BR']!['staff/profiles']!, english = locales.en!['staff/profiles']!;
  expect(f.fake.messages.map(message => message.subject)).toEqual([portuguese.inviteSubject, english.inviteSubject]);
  expect(f.fake.messages[0]!.html).toContain('<html lang="pt-BR">');
  expect(f.fake.messages[1]!.html).toContain('<html lang="en">');
});

it('writes a portal invitation in the invited member\'s language, else that of the member at the address, else the gym\'s', async () => {
  const f = await fixture(), home = await factory('households', f.gymId);
  const reader = await factory('members', f.gymId, { householdId: home.id, language: 'en', email: `${uuidv7()}@example.test` });
  const portal = createPortalInvitationService({ config: { ...config, tenancy: 'multi', passwordEnabled: false, passwordMode: 'off' },
    database: () => db.system.db, scope: db.forGym, householdScope: db.forHousehold, smtpConfigured: async () => true,
    mailer: async () => f.fake, loginLink: async () => {} });
  const invite = (email: string) => portal.invite({ gymId: f.gymId, userId: f.owner.userId, clock }, home.id,
    { email, scope: 'payer', delivery: 'email', sendGeneration: uuidv7() }, origin);
  await invite(reader.email!);
  await invite(`${uuidv7()}@example.test`);
  expect(f.fake.messages).toHaveLength(2);
  expect(f.fake.messages[0]!.html).toContain('<html lang="en">');
  expect(f.fake.messages[1]!.html).toContain('<html lang="pt-BR">');
});
