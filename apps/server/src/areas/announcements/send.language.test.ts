// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { announcements, members, smsDailyUsage, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { announcementSmsBody, announcementStopLine, smsSegments } from '@plaingym/shared';
import { announcementDraftSchema } from '@plaingym/shared/contracts';
import { locales } from '@plaingym/shared/locales';
import { TestClock } from '../../core/clock.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createSmsPhoneDigest, FakeSms } from '../../infra/sms/index.js';
import { createAnnouncementsService } from './send.js';

const db = useTestDatabase(), factory = createFactories(db);
const english = locales.en!['announcements/send']!, portuguese = locales['pt-BR']!['announcements/send']!;
const draft = announcementDraftSchema.parse({ subject: 'Classes', body: 'Classes resume Monday.', sms: { body: 'See you Monday.' } });

async function fixture() {
  const gymId = uuidv7(), clock = new TestClock('2026-11-10T15:00:00Z');
  await factory('gyms', gymId, { name: 'Cedar Gym', timezone: 'America/New_York', settings: { address: { country: 'US' } },
    memberEmailsEnabled: true, memberSmsEnabled: true });
  const user = await factory('authUser', gymId);
  await factory('staffRoles', gymId, { userId: user.id, role: 'owner' });
  const email = new FakeEmail(), sms = new FakeSms();
  const resolver = { resolve: async (id: string) => ({ gymId: id, name: 'Cedar Gym', sms }),
    configured: async () => true, status: async () => ({ source: 'gym' as const, unreadable: false }) };
  const service = createAnnouncementsService({ scope: db.forGym, clock, jobs: new FakeJobs(clock), smtp: { configured: async () => true },
    mailer: async () => email, origin: async () => 'https://gym.example.test', senderEmail: async () => user.email, demoMode: false,
    sms: { resolver, phoneDigest: createSmsPhoneDigest('announcement-language-tests') } });
  async function member(name: string, line: number, language: string | null = null) {
    const home = await factory('households', gymId), phone = `+1202555010${line}`;
    return factory('members', gymId, { householdId: home.id, firstName: name, status: 'active', language, email: `${name.toLowerCase()}@example.test`,
      phone, phoneE164: phone, smsAnnouncementsConsentAt: clock.now(), smsAnnouncementsConsentSource: 'portal' });
  }
  const actor = { gymId, userId: user.id };
  const send = (input = draft) => service.send(actor, { ...input, confirm: true, sendGeneration: uuidv7() });
  return { gymId, clock, email, sms, service, actor, member, send };
}

it('sends one announcement with each reader\'s own frame and opt-out line, keeping the gym\'s words', async () => {
  const f = await fixture();
  await f.member('Ana', 1, 'pt-BR');
  await f.member('Bob', 2);
  // Carla chose no language as a member; the one their lead chose on a public form counts.
  const carla = await f.member('Carla', 3);
  await factory('leads', f.gymId, { memberId: carla.id, language: 'pt-BR' });
  const row = await f.send();
  await f.service.run({ announcementId: row.id }, f.gymId);
  await f.service.runSms({ announcementId: row.id }, f.gymId);

  expect(f.email.messages).toHaveLength(3);
  for (const [name, own, other] of [['ana', portuguese, english], ['bob', english, portuguese], ['carla', portuguese, english]] as const) {
    const message = f.email.messages.find(sent => sent.to === `${name}@example.test`)!;
    expect(message.subject).toBe('Classes');
    expect(message.text).toContain('Classes resume Monday.');
    expect(message.text).toContain(own.unsubscribe);
    expect(message.text).not.toContain(other.unsubscribe);
    expect(message.html).toContain(`lang="${own === portuguese ? 'pt-BR' : 'en'}"`);
  }
  expect(english.smsStopLine).toBe(announcementStopLine);
  const texts = new Map(f.sms.messages.map(message => [message.to, message.body]));
  expect(texts.get('+12025550101')).toBe(`Cedar Gym: See you Monday.\n${portuguese.smsStopLine}`);
  expect(texts.get('+12025550102')).toBe(announcementSmsBody('Cedar Gym', 'See you Monday.'));
  expect(texts.get('+12025550103')).toBe(texts.get('+12025550101'));
});

it('counts the segments of the longest text any recipient gets, and refuses one too long for a reader', async () => {
  const f = await fixture();
  await f.member('Bob', 2);
  // Accented words make the text UCS-2: 70 characters in one segment. With the English line these words make exactly 70.
  const words = 'Aulão amanhã'.padEnd(70 - announcementSmsBody('Cedar Gym', '').length, '!');
  const input = { ...draft, sms: { body: words } };
  expect(smsSegments(announcementSmsBody('Cedar Gym', words))).toMatchObject({ segments: 1 });
  expect(await f.service.preview(f.gymId, input)).toMatchObject({ smsRecipientCount: 1, smsSegments: 1,
    smsLanguages: [{ language: 'en', readers: 1, segments: 1 }] });
  await f.member('Ana', 1, 'pt-BR');
  const both = await f.service.preview(f.gymId, input);
  expect(both).toMatchObject({ smsRecipientCount: 2, smsSegments: 2 });
  // One count for each language that has a text reader; the single count is the larger.
  expect(both.smsLanguages).toHaveLength(2);
  expect(both.smsLanguages).toEqual(expect.arrayContaining([
    { language: 'en', readers: 1, segments: 1 }, { language: 'pt-BR', readers: 1, segments: 2 }]));
  expect(both.smsSegments).toBe(Math.max(...both.smsLanguages!.map(item => item.segments)));

  // At 480 characters with the English line, the longer Portuguese line no longer fits.
  const long = { ...draft, sms: { body: 'x'.repeat(480 - announcementSmsBody('Cedar Gym', '').length) } };
  const refusal = { status: 400, details: { reason: ['sms_too_long'] } };
  await expect(f.service.preview(f.gymId, long)).rejects.toMatchObject(refusal);
  await expect(f.send(long)).rejects.toMatchObject(refusal);
  expect(await db.forGym(f.gymId, tx => tx.$count(announcements))).toBe(0);
});

it('refuses a text that fits every recipient\'s language but not another shipped language\'s opt-out line', async () => {
  const f = await fixture();
  await f.member('Bob', 2);
  const long = { ...draft, sms: { body: 'x'.repeat(480 - announcementSmsBody('Cedar Gym', '').length) } };
  expect(announcementSmsBody('Cedar Gym', long.sms.body)).toHaveLength(480);
  expect(portuguese.smsStopLine!.length).toBeGreaterThan(announcementStopLine.length);
  const refusal = { status: 400, details: { reason: ['sms_too_long'] } };
  await expect(f.service.preview(f.gymId, long)).rejects.toMatchObject(refusal);
  await expect(f.send(long)).rejects.toMatchObject(refusal);
  await expect(f.service.testSms(f.actor, { ...long, testTo: '+12025550109' })).rejects.toMatchObject(refusal);
  expect(await db.forGym(f.gymId, tx => tx.$count(announcements))).toBe(0);
  expect(await db.forGym(f.gymId, tx => tx.$count(smsDailyUsage))).toBe(0);
  expect(f.sms.messages).toHaveLength(0);
});

it('keeps a deferred text within 480 characters when its reader switches language before it goes out', async () => {
  const f = await fixture();
  const bob = await f.member('Bob', 2);
  // 22:00 in New York: texts wait until 08:00.
  f.clock.set('2026-11-11T03:00:00Z');
  const room = 480 - `Cedar Gym: \n${portuguese.smsStopLine}`.length;
  const input = { ...draft, sms: { body: 'x'.repeat(room) } };
  expect(await f.service.preview(f.gymId, input)).toMatchObject({ smsRecipientCount: 1 });
  const row = await f.send(input);
  await f.service.runSms({ announcementId: row.id }, f.gymId);
  expect(f.sms.messages).toHaveLength(0);

  await db.forGym(f.gymId, tx => tx.update(members).set({ language: 'pt-BR' }).where(eq(members.id, bob.id)));
  f.clock.set('2026-11-11T13:00:00Z');
  await f.service.runSms({ announcementId: row.id }, f.gymId);
  expect(f.sms.messages.map(message => message.body)).toEqual([`Cedar Gym: ${input.sms.body}\n${portuguese.smsStopLine}`]);
  expect(f.sms.messages[0]!.body).toHaveLength(480);
});
