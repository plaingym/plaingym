// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The tests read the queued send jobs in their isolated database.
import { auditEvents, credentialRecords, credentialReminderSends, credentialTypes, jobs, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { createAccountService } from '../../infra/auth/accounts.js';
import { authConfig } from '../../infra/auth/config.js';
import { DeliveryError, FakeEmail } from '../../infra/email/index.js';
import { PostgresJobs } from '../../infra/jobs/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createCredentialDigest } from './digest.js';
import { createCredentialNoticeJobs, credentialReminderScanJob } from './reminders.jobs.js';
import { createCredentialReminders, credentialReminderJob, type CredentialNoticeOptions } from './reminders.js';
import { dueStep, reminderSteps, takenForEarlierExpiry } from './reminders.steps.js';
import { createCredentialSubmissionsService } from './submissions.js';

const db = useTestDatabase(), factory = createFactories(db);
const accounts = createAccountService(authConfig({ AUTH_SECRET: 'credential-reminders-test-secret-at-least-32-chars' }, false), () => db.system.db);
const timezone = 'America/New_York';

describe('reminder steps', () => {
  const type = { restricted: false, expires: true, archivedAt: null, reminderDays: [7, 30], remindOnDay: true };
  it('are the reminder days largest first and the day itself, and none while a type is restricted, archived or never expires', () => {
    expect(reminderSteps(type)).toEqual([30, 7, 0]);
    expect(reminderSteps({ ...type, restricted: true })).toEqual([]);
    expect(reminderSteps({ ...type, expires: false })).toEqual([]);
    expect(reminderSteps({ ...type, archivedAt: new Date() })).toEqual([]);
    expect(reminderSteps({ ...type, reminderDays: [], remindOnDay: false })).toEqual([]);
  });
  it('is due at the smallest step reached, and never before the first or after the expiry date', () => {
    const steps = [30, 7, 0];
    expect(dueStep(steps, '2026-06-10', '2026-05-10')).toBeNull();
    expect(dueStep(steps, '2026-06-10', '2026-05-11')).toBe(30);
    expect(dueStep(steps, '2026-06-10', '2026-06-02')).toBe(30);
    expect(dueStep(steps, '2026-06-10', '2026-06-03')).toBe(7);
    expect(dueStep(steps, '2026-06-10', '2026-06-09')).toBe(7);
    expect(dueStep(steps, '2026-06-10', '2026-06-10')).toBe(0);
    expect(dueStep(steps, '2026-06-10', '2026-06-11')).toBeNull();
    expect(dueStep([30, 7], '2026-06-10', '2026-06-10')).toBe(7);
  });
  it('tell a step taken for an earlier expiry date from one taken for the current date', () => {
    expect(takenForEarlierExpiry(30, '2026-05-11', '2026-06-10')).toBe(false);
    expect(takenForEarlierExpiry(30, '2026-05-11', '2026-05-20')).toBe(false);
    expect(takenForEarlierExpiry(30, '2026-05-11', '2026-06-11')).toBe(true);
    expect(takenForEarlierExpiry(0, '2026-06-10', '2027-06-10')).toBe(true);
  });
});

async function fixture(options: { memberEmails?: boolean } = {}) {
  const gymId = uuidv7(), clock = new TestClock('2026-05-10T15:00:00Z');
  await factory('gyms', gymId, { name: 'Riverside Gym', timezone, memberEmailsEnabled: options.memberEmails ?? true });
  const email = new FakeEmail(), settings = createGymSettingsAccessor({ scope: db.forGym });
  let prepared = true;
  function compose() {
    const queue = new PostgresJobs({ database: db, clock, listGyms: async () => [{ gymId, timezone }] });
    const notices: CredentialNoticeOptions = { jobs: queue, settings, accounts, scope: db.forGym, clock,
      prepare: async () => prepared ? { email, origin: 'https://gym.example.invalid', gymName: 'Riverside Gym' } : null };
    const reminders = createCredentialReminders(notices), digest = createCredentialDigest(notices);
    createServerRegistry({ jobs: createCredentialNoticeJobs(() => ({ reminders, digest }), db.forGym) }).registerJobs(queue, new Set());
    return { queue, reminders, digest };
  }
  const type = async (values: Record<string, unknown> = {}) => (await factory('credentialTypes', gymId,
    { name: 'Governing body membership', holders: 'both', expires: true, reminderDays: [30, 7], remindOnDay: true, ...values })).id;
  const household = await factory('households', gymId, { email: 'family@example.invalid' });
  const member = async (values: Record<string, unknown> = {}) => (await factory('members', gymId,
    { householdId: household.id, firstName: 'Kim', lastName: 'Lee', status: 'active', email: 'kim@example.invalid', ...values })).id;
  const record = async (typeId: string, values: Record<string, unknown>) => (await factory('credentialRecords', gymId,
    { typeId, status: 'current', ...values })).id;
  const sends = () => db.forGym(gymId, tx => tx.select().from(credentialReminderSends));
  const sendJobs = () => db.forGym(gymId, tx => tx.select().from(jobs).where(eq(jobs.name, credentialReminderJob)));
  return { gymId, clock, email, type, household, member, record, sends, sendJobs, compose, noPrepare: () => { prepared = false; }, ...compose() };
}
async function drain(queue: PostgresJobs) {
  for (let n = 0; n < 30; n++) if (!await queue.runNext()) return;
  throw new Error('Jobs did not drain');
}
/** Runs the day's scan through its job, as the schedule would, and every email it queues. */
async function day(f: Awaited<ReturnType<typeof fixture>>, at: string, queue = f.queue) {
  f.clock.set(at);
  await queue.enqueue(credentialReminderScanJob, {}, { gymId: f.gymId, timezone, idempotencyKey: `scan:${at}` });
  await drain(queue);
}

describe('expiry reminders', () => {
  it('go for a type whose name holds a line break, with the subject on one line', async () => {
    const f = await fixture(), typeId = await f.type({ name: 'Governing body\r\nBcc: other@example.invalid' }), memberId = await f.member();
    await f.record(typeId, { memberId, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    await day(f, '2026-06-10T15:00:00Z');
    expect(f.email.messages.map(message => [message.to, message.subject])).toEqual([
      ['kim@example.invalid', 'Governing body  Bcc: other@example.invalid expires on June 10, 2026'],
      ['kim@example.invalid', 'Governing body  Bcc: other@example.invalid expires today']]);
  });
  it('arrive once at 30 and 7 days and on the day, through a restart and across the gym\'s midnight', async () => {
    const f = await fixture(), typeId = await f.type(), memberId = await f.member();
    const recordId = await f.record(typeId, { memberId, expiresOn: '2026-06-10' });
    await day(f, '2026-05-10T15:00:00Z');
    expect(f.email.messages).toHaveLength(0);
    await day(f, '2026-05-11T15:00:00Z');
    expect(f.email.messages.map(message => [message.to, message.subject])).toEqual([['kim@example.invalid', 'Governing body membership expires on June 10, 2026']]);
    expect(f.email.messages[0]!.text).toContain('Kim\'s Governing body membership expires on June 10, 2026.');
    // The same day again, and after a restart (a new queue and service), finds the step taken.
    await day(f, '2026-05-11T20:00:00Z');
    const restarted = f.compose();
    await day(f, '2026-05-11T21:00:00Z', restarted.queue);
    await day(f, '2026-05-20T15:00:00Z', restarted.queue);
    expect(f.email.messages).toHaveLength(1);
    await day(f, '2026-06-03T15:00:00Z');
    expect(f.email.messages).toHaveLength(2);
    // 23:59 on June 9 in New York is already June 10 in UTC: still the day before in the gym.
    await day(f, '2026-06-10T03:59:00Z');
    expect(f.email.messages).toHaveLength(2);
    await day(f, '2026-06-10T04:01:00Z');
    expect(f.email.messages.map(message => message.subject)).toEqual(['Governing body membership expires on June 10, 2026',
      'Governing body membership expires on June 10, 2026', 'Governing body membership expires today']);
    await day(f, '2026-06-11T15:00:00Z');
    expect(f.email.messages).toHaveLength(3);
    expect((await f.sends()).map(send => send.step).sort((a, b) => a - b)).toEqual([0, 7, 30]);
    expect(await f.sendJobs()).toHaveLength(3);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'credential.reminder.queued')));
    expect(audits.map(audit => audit.targetId)).toEqual([recordId, recordId, recordId]);
  });

  it('send once when the send job is retried after a refusal, and never again after a possibly accepted attempt', async () => {
    const f = await fixture(), typeId = await f.type(), memberId = await f.member();
    await f.record(typeId, { memberId, expiresOn: '2026-06-10' });
    f.email.respondNext(new DeliveryError('not_accepted', 'Refused'));
    await day(f, '2026-05-11T15:00:00Z');
    expect(f.email.messages).toHaveLength(0);
    f.clock.set('2026-05-11T16:00:00Z');
    await drain(f.queue);
    expect(f.email.messages).toHaveLength(1);

    const other = await f.member({ firstName: 'Ana', email: 'ana@example.invalid' });
    await f.record(typeId, { memberId: other, expiresOn: '2026-06-11' });
    f.email.respondNext(new DeliveryError('unknown', 'Lost reply'));
    await day(f, '2026-05-12T15:00:00Z');
    f.clock.set('2026-05-12T18:00:00Z');
    await drain(f.queue);
    // The lost reply may have reached Ana: it is never sent again.
    expect(f.email.messages.map(message => message.to)).toEqual(['kim@example.invalid']);
  });

  it('a renewal recorded before a step cancels it and the later ones', async () => {
    const f = await fixture(), typeId = await f.type(), memberId = await f.member();
    await f.record(typeId, { memberId, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    expect(f.email.messages).toHaveLength(1);
    await f.record(typeId, { memberId, expiresOn: '2027-06-10' });
    for (const at of ['2026-06-03T15:00:00Z', '2026-06-10T15:00:00Z']) await day(f, at);
    expect(f.email.messages).toHaveLength(1);

    // A renewal recorded between the scan and the send drops the queued email too.
    const other = await f.member({ firstName: 'Ana', email: 'ana@example.invalid' });
    await f.record(typeId, { memberId: other, expiresOn: '2026-07-01' });
    f.clock.set('2026-06-24T15:00:00Z');
    await f.reminders.remind(f.gymId);
    await f.record(typeId, { memberId: other, expiresOn: '2027-07-01' });
    await drain(f.queue);
    expect(f.email.messages).toHaveLength(1);
  });

  it('an expiry edited in place gets the new date\'s steps once each, and a step queued for the old date is dropped', async () => {
    const f = await fixture(), typeId = await f.type(), memberId = await f.member();
    const recordId = await f.record(typeId, { memberId, expiresOn: '2026-06-10' });
    const editExpiry = (id: string, expiresOn: string) =>
      db.forGym(f.gymId, tx => tx.update(credentialRecords).set({ expiresOn }).where(eq(credentialRecords.id, id)));
    for (const at of ['2026-05-11T15:00:00Z', '2026-06-03T15:00:00Z', '2026-06-10T15:00:00Z']) await day(f, at);
    expect(f.email.messages).toHaveLength(3);
    // Staff correct the date a year on instead of recording a renewal: its steps start again, once each.
    await editExpiry(recordId, '2027-06-10');
    for (const at of ['2026-06-11T15:00:00Z', '2027-05-10T15:00:00Z', '2027-05-11T15:00:00Z', '2027-05-11T20:00:00Z',
      '2027-06-03T15:00:00Z', '2027-06-04T15:00:00Z', '2027-06-10T15:00:00Z', '2027-06-10T20:00:00Z']) await day(f, at);
    expect(f.email.messages.slice(3).map(message => message.subject)).toEqual(['Governing body membership expires on June 10, 2027',
      'Governing body membership expires on June 10, 2027', 'Governing body membership expires today']);
    expect((await f.sends()).map(send => send.step).sort((a, b) => a - b)).toEqual([0, 7, 30]);
    expect(await f.sendJobs()).toHaveLength(6);

    // A date moved between the scan and the send: the queued email for the old date never goes.
    const other = await f.member({ firstName: 'Ana', email: 'ana@example.invalid' });
    const otherRecord = await f.record(typeId, { memberId: other, expiresOn: '2027-07-01' });
    f.clock.set('2027-06-24T15:00:00Z');
    await f.reminders.remind(f.gymId);
    await editExpiry(otherRecord, '2028-07-01');
    await drain(f.queue);
    expect(f.email.messages.filter(message => message.to === 'ana@example.invalid')).toHaveLength(0);
    await day(f, '2028-06-01T15:00:00Z');
    expect(f.email.messages.filter(message => message.to === 'ana@example.invalid').map(message => message.subject))
      .toEqual(['Governing body membership expires on July 1, 2028']);
  });

  it('a stored send job without the expiry date it was taken for still sends for the record\'s date', async () => {
    const f = await fixture(), typeId = await f.type(), memberId = await f.member();
    const recordId = await f.record(typeId, { memberId, expiresOn: '2026-06-10' });
    f.clock.set('2026-05-11T15:00:00Z');
    await f.queue.enqueue(credentialReminderJob, { recordId, step: 30 }, { gymId: f.gymId, timezone, idempotencyKey: 'stored' });
    await drain(f.queue);
    expect(f.email.messages.map(message => message.subject)).toEqual(['Governing body membership expires on June 10, 2026']);
    // It keeps the delivery key it was queued under: running it again finds the email sent.
    await f.queue.enqueue(credentialReminderJob, { recordId, step: 30 }, { gymId: f.gymId, timezone, idempotencyKey: 'stored-again' });
    await drain(f.queue);
    expect(f.email.messages).toHaveLength(1);
  });

  it('go to a minor\'s household, to a staff login and in the reader\'s language, and skip an opted-out address', async () => {
    const f = await fixture(), typeId = await f.type({ allowsSelfSubmission: true });
    const minor = await f.member({ firstName: 'Mia', dateOfBirth: '2016-01-01', email: 'mia@example.invalid' });
    const portuguese = await f.member({ firstName: 'Rui', email: 'rui@example.invalid', language: 'pt-BR' });
    const optedOut = await f.member({ firstName: 'Zoe', email: 'zoe@example.invalid', emailOptOut: true });
    const login = await factory('authUser', f.gymId, { email: 'coach@example.invalid' });
    await factory('staffRoles', f.gymId, { userId: login.id, role: 'coach' });
    const coach = await factory('staffProfiles', f.gymId, { userId: login.id, displayName: 'Coach Sam' });
    for (const memberId of [minor, portuguese, optedOut]) await f.record(typeId, { memberId, expiresOn: '2026-06-10' });
    await f.record(typeId, { staffProfileId: coach.id, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    const sent = new Map(f.email.messages.map(message => [message.to, message]));
    expect([...sent.keys()].sort()).toEqual(['coach@example.invalid', 'family@example.invalid', 'rui@example.invalid']);
    expect(sent.get('family@example.invalid')!.text).toContain('Mia\'s Governing body membership');
    // Each link opens the renewal form: the portal's page for the member and type, the staff user's account for the type.
    expect(sent.get('family@example.invalid')!.text).toContain(`https://gym.example.invalid/portal/credentials?member=${minor}&type=${typeId}`);
    expect(sent.get('coach@example.invalid')!.text).toContain(`https://gym.example.invalid/admin/account?type=${typeId}`);
    expect(sent.get('rui@example.invalid')!.subject).toBe('Governing body membership vence em 10 de junho de 2026');
    // The opted-out address took no step, so it could still get one once reachable.
    expect(await f.sends()).toHaveLength(3);
  });

  it('reach a former coach who is still a member for a record left on the old profile, only for a type members hold', async () => {
    const f = await fixture(), shared = await f.type({ allowsSelfSubmission: true }), staffOnly = await f.type({ name: 'Coaching license', holders: 'staff' });
    const stays = await f.member({ firstName: 'Ana', email: 'ana@example.invalid' }), cancelled = await f.member({ firstName: 'Bo', email: 'bo@example.invalid', status: 'cancelled' });
    const minor = await f.member({ firstName: 'Cy', email: 'cy@example.invalid', dateOfBirth: '2016-01-01' });
    // Each login lost its staff role: the profile is former.
    const former = async (name: string, memberId: string) => factory('staffProfiles', f.gymId,
      { userId: (await factory('authUser', f.gymId, { email: `${name.toLowerCase()}@coach.example.invalid` })).id, displayName: name, memberId });
    const [ana, bo, cy] = [await former('Ana', stays), await former('Bo', cancelled), await former('Cy', minor)];
    for (const profile of [ana, bo, cy]) await f.record(shared, { staffProfileId: profile.id, expiresOn: '2026-06-10' });
    await f.record(staffOnly, { staffProfileId: ana.id, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    // Ana at her own address and Cy's household's payer; neither the cancelled member nor the staff-only type, and never the old login.
    expect(f.email.messages.map(message => message.to).sort()).toEqual(['ana@example.invalid', 'family@example.invalid']);
    const sent = new Map(f.email.messages.map(message => [message.to, message]));
    expect(sent.get('ana@example.invalid')!.text).toContain('Ana\'s Governing body membership expires on June 10, 2026.');
    expect(sent.get('ana@example.invalid')!.text).toContain(`https://gym.example.invalid/portal/credentials?member=${stays}&type=${shared}`);
    expect(sent.get('family@example.invalid')!.text).toContain('Cy\'s Governing body membership');
    expect(await f.sends()).toHaveLength(2);
  });

  it('reach the coach the digest lists a record under, once: one linked to a cancelled member, and one whose member has a former profile too', async () => {
    const f = await fixture(), license = await f.type({ name: 'Coaching license', holders: 'staff', allowsSelfSubmission: true });
    const login = async (name: string, current: boolean) => {
      const user = await factory('authUser', f.gymId, { email: `${name}.${f.gymId.slice(-12)}@example.invalid` });
      if (current) await factory('staffRoles', f.gymId, { userId: user.id, role: 'coach' });
      return user;
    };
    const profile = async (name: string, current: boolean, memberId: string) =>
      factory('staffProfiles', f.gymId, { userId: (await login(name, current)).id, displayName: name, memberId });
    // A current coach whose own membership ended; the record sits on the member.
    const left = await f.member({ firstName: 'Bo', email: 'bo@example.invalid', status: 'cancelled' });
    await profile('bo', true, left);
    const onMember = await f.record(license, { memberId: left, expiresOn: '2026-06-10' });
    // A coach who came back with a new login; the record sits on the profile of the old one.
    const back = await f.member({ firstName: 'Ana', email: 'ana@example.invalid' });
    const old = await profile('ana.old', false, back);
    await profile('ana.new', true, back);
    const onFormer = await f.record(license, { staffProfileId: old.id, expiresOn: '2026-06-10' });
    // Another gym's coach linked to a cancelled member there gets nothing from this gym's run.
    const other = await fixture(), otherType = await other.type({ name: 'Coaching license', holders: 'staff' });
    const gone = await other.member({ status: 'cancelled' });
    const elsewhere = await factory('authUser', other.gymId, { email: `elsewhere.${other.gymId.slice(-12)}@example.invalid` });
    await factory('staffRoles', other.gymId, { userId: elsewhere.id, role: 'coach' });
    await factory('staffProfiles', other.gymId, { userId: elsewhere.id, displayName: 'Elsewhere', memberId: gone });
    await other.record(otherType, { memberId: gone, expiresOn: '2026-06-10' });

    await day(f, '2026-05-11T15:00:00Z');
    await day(f, '2026-05-12T15:00:00Z');
    const suffix = `.${f.gymId.slice(-12)}@example.invalid`;
    expect(f.email.messages.map(message => message.to).sort()).toEqual([`ana.new${suffix}`, `bo${suffix}`]);
    for (const message of f.email.messages) {
      expect(message.subject).toBe('Coaching license expires on June 10, 2026');
      expect(message.text).toContain(`https://gym.example.invalid/admin/account?type=${license}`);
    }
    expect((await f.sends()).map(send => send.recordId).sort()).toEqual([onMember, onFormer].sort());
    expect(await other.sends()).toHaveLength(0);
  });

  it('go to the member while they are listed for a type both hold, and still to a trial member', async () => {
    const f = await fixture(), shared = await f.type();
    const coachOf = async (name: string, memberId: string) => {
      const user = await factory('authUser', f.gymId, { email: `${name}.${f.gymId.slice(-12)}@example.invalid` });
      await factory('staffRoles', f.gymId, { userId: user.id, role: 'coach' });
      return factory('staffProfiles', f.gymId, { userId: user.id, displayName: name, memberId });
    };
    const kim = await f.member(), bo = await f.member({ firstName: 'Bo', email: 'bo@example.invalid', status: 'cancelled' });
    const trial = await f.member({ firstName: 'Tia', email: 'tia@example.invalid', status: 'trial' });
    await f.record(shared, { staffProfileId: (await coachOf('kim', kim)).id, expiresOn: '2026-06-10' });
    await coachOf('bo', bo);
    await f.record(shared, { memberId: bo, expiresOn: '2026-06-10' });
    await f.record(shared, { memberId: trial, expiresOn: '2026-06-10' });
    // A coach on a trial: the report lists the coach.
    const coaching = await f.member({ firstName: 'Uma', email: 'uma@example.invalid', status: 'trial' });
    await coachOf('uma', coaching);
    await f.record(shared, { memberId: coaching, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    // Kim's own address, not the staff login; Bo's staff login, since their membership ended, and Uma's.
    const suffix = `.${f.gymId.slice(-12)}@example.invalid`;
    expect(f.email.messages.map(message => message.to).sort()).toEqual([`bo${suffix}`, 'kim@example.invalid', 'tia@example.invalid', `uma${suffix}`]);
    expect(await f.sends()).toHaveLength(4);
  });

  it('reach a coach without a login as the member the record sits on, once, unless their membership ended', async () => {
    const f = await fixture(), license = await f.type({ name: 'Coaching license', holders: 'staff' });
    const profile = (memberId: string, userId: string | null = null) =>
      factory('staffProfiles', f.gymId, { userId, displayName: 'Coach', memberId });
    const kim = await f.member(), ana = await f.member({ firstName: 'Ana', email: 'ana@example.invalid' });
    await profile(kim);
    // The report lists the older profile, which has no login; the newer one has, so the reminder goes there.
    await profile(ana);
    const login = await factory('authUser', f.gymId, { email: `ana.${f.gymId.slice(-12)}@example.invalid` });
    await factory('staffRoles', f.gymId, { userId: login.id, role: 'coach' });
    await profile(ana, login.id);
    const left = await f.member({ firstName: 'Bo', email: 'bo@example.invalid', status: 'cancelled' });
    const erased = await f.member({ firstName: 'Gone', email: 'gone@example.invalid', anonymizedAt: new Date('2026-05-01T00:00:00Z') });
    for (const memberId of [left, erased]) await profile(memberId);
    for (const memberId of [kim, ana, left, erased]) await f.record(license, { memberId, expiresOn: '2026-06-10' });
    const own = await factory('staffProfiles', f.gymId, { userId: null, displayName: 'Guest coach' });
    await f.record(license, { staffProfileId: own.id, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    await day(f, '2026-05-12T15:00:00Z');
    expect(f.email.messages.map(message => message.to).sort()).toEqual([`ana.${f.gymId.slice(-12)}@example.invalid`, 'kim@example.invalid']);
    expect(await f.sends()).toHaveLength(2);
  });

  /** A staff login with a profile linked to the member; `current` false for one whose login lost its staff role. */
  async function coachOf(f: Awaited<ReturnType<typeof fixture>>, name: string, memberId: string | null,
    options: { current?: boolean; email?: string } = {}) {
    const email = options.email ?? `${name}.${f.gymId.slice(-12)}@example.invalid`;
    const user = await factory('authUser', f.gymId, { email });
    if (options.current ?? true) await factory('staffRoles', f.gymId, { userId: user.id, role: 'coach' });
    const profile = await factory('staffProfiles', f.gymId, { userId: user.id, displayName: name, memberId });
    return { id: profile.id, userId: user.id, email };
  }
  const recipients = (f: Awaited<ReturnType<typeof fixture>>) => f.email.messages.map(message => message.to).sort();

  it('reach a coach\'s login for a record on their own profile when the member can\'t be reached, unless they opted out', async () => {
    const f = await fixture(), typeId = await f.type();
    const bounced = await coachOf(f, 'bounced', await f.member({ email: 'bounced@example.invalid', emailDeliverable: false }));
    const nowhere = await factory('households', f.gymId, { email: null });
    const unaddressed = await coachOf(f, 'unaddressed', await f.member({ email: null, householdId: nowhere.id }));
    const optedOut = await coachOf(f, 'optedout', await f.member({ email: 'out@example.invalid', emailOptOut: true }));
    const former = await coachOf(f, 'former', await f.member({ email: 'former@example.invalid', emailDeliverable: false }), { current: false });
    const reached = await coachOf(f, 'reached', await f.member({ email: 'reached@example.invalid' }));
    for (const coach of [bounced, unaddressed, optedOut, former, reached]) await f.record(typeId, { staffProfileId: coach.id, expiresOn: '2026-06-10' });
    // A record kept on the member, not on the coach's profile, never goes round to the login.
    const onMember = await f.member({ email: 'member@example.invalid', emailDeliverable: false });
    await coachOf(f, 'onmember', onMember);
    await f.record(typeId, { memberId: onMember, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    await day(f, '2026-05-12T15:00:00Z');
    expect(recipients(f)).toEqual([bounced.email, 'reached@example.invalid', unaddressed.email]);
    for (const message of f.email.messages.filter(message => message.to !== 'reached@example.invalid'))
      expect(message.text).toContain('expires on June 10, 2026');
    expect(await f.sends()).toHaveLength(3);

    // With member emails off, the coach's login too, but not against an opt-out.
    const quiet = await fixture({ memberEmails: false }), quietType = await quiet.type();
    const on = await coachOf(quiet, 'on', await quiet.member());
    const off = await coachOf(quiet, 'off', await quiet.member({ emailOptOut: true }));
    for (const coach of [on, off]) await quiet.record(quietType, { staffProfileId: coach.id, expiresOn: '2026-06-10' });
    await day(quiet, '2026-05-11T15:00:00Z');
    expect(recipients(quiet)).toEqual([on.email]);
    expect(await quiet.sends()).toHaveLength(1);
    expect(f.email.messages).toHaveLength(3);
  });

  it('never go round to a coach\'s login at the very address that bounced or opted out, and leave the step open', async () => {
    const f = await fixture(), typeId = await f.type(), suffix = `.${f.gymId.slice(-12)}@example.invalid`;
    // One address for the membership and the login, written as the gym typed it.
    const bounced = await f.member({ email: `Kim${suffix}`, emailDeliverable: false });
    const kim = await coachOf(f, 'kim', bounced, { email: `kim${suffix}` });
    // A coach under 18 whose login is the household's address, where the parent opted out.
    const household = await factory('households', f.gymId, { email: `home${suffix}` });
    await f.member({ email: `home${suffix}`, householdId: household.id, emailOptOut: true });
    const young = await coachOf(f, 'young', await f.member({ email: null, householdId: household.id, dateOfBirth: '2010-01-01' }), { email: `home${suffix}` });
    for (const coach of [kim, young]) await f.record(typeId, { staffProfileId: coach.id, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    expect(f.email.messages).toHaveLength(0);
    expect(await f.sends()).toHaveLength(0);
    // The address works again: the step was left open.
    await db.forGym(f.gymId, tx => tx.update(members).set({ emailDeliverable: true }).where(eq(members.id, bounced)));
    await day(f, '2026-05-12T15:00:00Z');
    expect(recipients(f).map(to => to.toLowerCase())).toEqual([`kim${suffix}`]);
    expect(await f.sends()).toHaveLength(1);
  });

  it('reach a coach\'s login for a record left on their profile once its type is for members only and their member status gets none', async () => {
    const f = await fixture(), typeId = await f.type({ holders: 'members', allowsSelfSubmission: true });
    const linked = async (name: string, values: Record<string, unknown>, current = true) => {
      const memberId = await f.member({ email: `${name}.member@example.invalid`, ...values });
      const coach = await coachOf(f, name, memberId, { current });
      await f.record(typeId, { staffProfileId: coach.id, expiresOn: '2026-06-10' });
      return coach;
    };
    const reached = [await linked('trial', { status: 'trial' }), await linked('visitor', { status: 'visitor' }),
      await linked('prospect', { status: 'prospect' }), await linked('left', { status: 'cancelled' })];
    await linked('optedout', { status: 'trial', emailOptOut: true });
    await linked('former', { status: 'trial' }, false);
    // Another gym's run takes nothing from this gym, and this gym's nothing from it.
    const other = await fixture(), otherType = await other.type({ holders: 'members' });
    const elsewhere = await coachOf(other, 'elsewhere', await other.member({ status: 'trial' }));
    await other.record(otherType, { staffProfileId: elsewhere.id, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    expect(recipients(f)).toEqual(reached.map(coach => coach.email).sort());
    for (const message of f.email.messages) expect(message.text).toContain(`https://gym.example.invalid/admin/account?type=${typeId}`);
    expect(await f.sends()).toHaveLength(4);
    expect(other.email.messages).toHaveLength(0);
    expect(await other.sends()).toHaveLength(0);
  });

  const link = 'https://gym.example.invalid';
  const messageTo = (f: Awaited<ReturnType<typeof fixture>>, address: string) => {
    const found = f.email.messages.filter(message => message.to.toLowerCase() === address.toLowerCase());
    expect(found).toHaveLength(1);
    return found[0]!;
  };

  it('send a staff login that reads about someone else to the gym\'s staff, without a portal link', async () => {
    const f = await fixture(), typeId = await f.type({ allowsSelfSubmission: true }), desk = await f.type({ name: 'First aid' });
    const suffix = `.${f.gymId.slice(-12)}@example.invalid`;
    const childOf = async (parent: string, values: Record<string, unknown> = {}, type = typeId) => {
      const household = await factory('households', f.gymId, { email: `${parent}${suffix}` });
      await coachOf(f, parent, await f.member({ email: `${parent}${suffix}`, householdId: household.id, ...values }), { email: `${parent}${suffix}` });
      const child = await f.member({ firstName: 'Mia', email: null, householdId: household.id, dateOfBirth: '2016-01-01' });
      await f.record(type, { memberId: child, expiresOn: '2026-06-10' });
    };
    await childOf('parent');
    await childOf('pai', { language: 'pt-BR' });
    await childOf('desk', {}, desk);
    // An adult without an address of their own, read at the household's, which is the coach's login.
    const shared = await factory('households', f.gymId, { email: `shared${suffix}` });
    await coachOf(f, 'shared', null);
    const adult = await f.member({ firstName: 'Ana', email: null, householdId: shared.id });
    await f.record(typeId, { memberId: adult, expiresOn: '2026-06-10' });
    // A coach whose profile isn't linked to their member record: the portal's link would open the admin for them too.
    await coachOf(f, 'unlinked', null);
    await f.record(typeId, { memberId: await f.member({ firstName: 'Uma', email: `unlinked${suffix}` }), expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');

    // One email for each record, to its own household's address and nobody else's.
    expect(recipients(f)).toEqual([`desk${suffix}`, `pai${suffix}`, `parent${suffix}`, `shared${suffix}`, `unlinked${suffix}`]);
    for (const [address, holder] of [[`parent${suffix}`, 'Mia'], [`shared${suffix}`, 'Ana'], [`unlinked${suffix}`, 'Uma']] as const) {
      const message = messageTo(f, address);
      expect(message.text).toContain(`please send the new details to the gym, whose staff add them on ${holder}'s member profile.`);
      expect(message.text).not.toContain(link);
      expect(message.html).not.toContain('/portal');
    }
    const portuguese = messageTo(f, `pai${suffix}`);
    expect(portuguese.text).toContain('envie os novos dados para a academia, cuja equipe os adiciona ao perfil de aluno de Mia.');
    expect(portuguese.text).not.toContain(link);
    // A type that takes no submissions reads as before.
    expect(messageTo(f, `desk${suffix}`).text).toContain('please give the new details to the gym.');
  });

  it('reach a current coach\'s login for a members\' record on a profile with no member linked, with no page that lacks the form', async () => {
    const f = await fixture(), typeId = await f.type({ holders: 'members', allowsSelfSubmission: true });
    const record = (profileId: string) => f.record(typeId, { staffProfileId: profileId, expiresOn: '2026-06-10' });
    // Another household's coach, and another unlinked login: neither reads anyone else's.
    await coachOf(f, 'stranger', await f.member({ householdId: (await factory('households', f.gymId, { email: null })).id }));
    await coachOf(f, 'loose', null);
    const coach = await coachOf(f, 'coach', null);
    await record(coach.id);
    await record((await coachOf(f, 'former', null, { current: false })).id);
    await record((await factory('staffProfiles', f.gymId, { userId: null, displayName: 'Guest', memberId: null })).id);
    const other = await fixture(), otherType = await other.type({ holders: 'members' });
    const elsewhere = await coachOf(other, 'elsewhere', null);
    await other.record(otherType, { staffProfileId: elsewhere.id, expiresOn: '2026-06-10' });

    await day(f, '2026-05-11T15:00:00Z');
    await day(f, '2026-05-12T15:00:00Z');
    expect(recipients(f)).toEqual([coach.email]);
    expect(f.email.messages[0]!.text).toContain('coach\'s Governing body membership expires on June 10, 2026.');
    expect(f.email.messages[0]!.text).toContain('please give the new details to the gym.');
    expect(f.email.messages[0]!.text).not.toContain(link);
    expect(await f.sends()).toHaveLength(1);
    expect(other.email.messages).toHaveLength(0);
    expect(await other.sends()).toHaveLength(0);
    // The account page has no form for that type on that profile.
    const own = await createCredentialSubmissionsService({ scope: db.forGym, clock: f.clock })
      .own({ gymId: f.gymId, userId: coach.userId, roles: ['coach'], timezone });
    expect(own.data.credentials.find(credential => credential.type.id === typeId)?.canSubmit).not.toBe(true);
  });

  it('try the login of another current profile of the same member when the record\'s own profile has none', async () => {
    const f = await fixture(), typeId = await f.type({ holders: 'members', allowsSelfSubmission: true });
    const suffix = `.${f.gymId.slice(-12)}@example.invalid`;
    const noLogin = (memberId: string | null) => factory('staffProfiles', f.gymId, { userId: null, displayName: 'Old', memberId });
    const record = (profileId: string) => f.record(typeId, { staffProfileId: profileId, expiresOn: '2026-06-10' });
    const memberAt = (name: string, values: Record<string, unknown> = {}) =>
      f.member({ firstName: name, email: `${name}.member${suffix}`, emailDeliverable: false, ...values });
    // Another household's coach, a login with no member, and a profile with neither: none of these is anyone else's way in.
    const household = await factory('households', f.gymId, { email: `stranger${suffix}` });
    await coachOf(f, 'stranger', await f.member({ email: `stranger${suffix}`, householdId: household.id }));
    await coachOf(f, 'loose', null);
    await record((await noLogin(null)).id);

    // Two current logins: one email, at the older profile's. A former profile older than both is passed over.
    const two = await memberAt('two'), twoOld = await noLogin(two);
    await coachOf(f, 'before', two, { current: false });
    const first = await coachOf(f, 'first', two);
    await coachOf(f, 'later', two);
    await record(twoOld.id);
    // The record on a former profile, while the same member coaches through another login.
    const back = await memberAt('back');
    const gone = await coachOf(f, 'gone', back, { current: false });
    const returned = await coachOf(f, 'returned', back);
    await record(gone.id);
    // Only a former profile besides: nobody.
    const left = await memberAt('left'), leftOld = await noLogin(left);
    await coachOf(f, 'leftformer', left, { current: false });
    await record(leftOld.id);
    // The record's own login comes before an older profile's.
    const mine = await memberAt('mine');
    await coachOf(f, 'oldermine', mine);
    const own = await coachOf(f, 'ownmine', mine);
    await record(own.id);
    // The other login is at the address that bounced: not written to, and the step stays open.
    const bounced = await memberAt('bounced'), bouncedOld = await noLogin(bounced);
    await coachOf(f, 'bouncedlogin', bounced, { email: `bounced.member${suffix}` });
    const bouncedRecord = await record(bouncedOld.id);
    // Opted out of email: not through any login.
    const out = await memberAt('out', { emailDeliverable: true, emailOptOut: true }), outOld = await noLogin(out);
    await coachOf(f, 'outlogin', out);
    await record(outOld.id);
    // A member who can be reached is, and no login is used.
    const fine = await memberAt('fine', { emailDeliverable: true }), fineOld = await noLogin(fine);
    await coachOf(f, 'finelogin', fine);
    await record(fineOld.id);
    // Another gym's coach gets that gym's alone.
    const other = await fixture(), otherType = await other.type({ holders: 'members' });
    const theirs = await other.member({ email: 'theirs@example.invalid', emailDeliverable: false });
    const theirsOld = await factory('staffProfiles', other.gymId, { userId: null, displayName: 'Old', memberId: theirs });
    await coachOf(other, 'theirs', theirs);
    await other.record(otherType, { staffProfileId: theirsOld.id, expiresOn: '2026-06-10' });

    await day(f, '2026-05-11T15:00:00Z');
    await day(f, '2026-05-12T15:00:00Z');
    expect(recipients(f)).toEqual([`fine.member${suffix}`, first.email, own.email, returned.email].sort());
    for (const coach of [first, returned, own]) expect(messageTo(f, coach.email).text).toContain(`${link}/admin/account?type=${typeId}`);
    expect((await f.sends())).toHaveLength(4);
    expect((await f.sends()).map(send => send.recordId)).not.toContain(bouncedRecord);
    expect(other.email.messages).toHaveLength(0);
    expect(await other.sends()).toHaveLength(0);
  });

  it('link a member who is also staff to their account page, which holds the form, and anyone else to the portal', async () => {
    const f = await fixture(), typeId = await f.type({ allowsSelfSubmission: true });
    const suffix = `.${f.gymId.slice(-12)}@example.invalid`;
    const memberAt = async (address: string, values: Record<string, unknown> = {}) => {
      const memberId = await f.member({ email: address, ...values });
      await f.record(typeId, { memberId, expiresOn: '2026-06-10' });
      return memberId;
    };
    // The same address as their login, written as the gym typed it.
    const coaching = await memberAt(`Kim${suffix}`);
    const kim = await coachOf(f, 'kim', coaching, { email: `kim${suffix}` });
    const plain = await memberAt(`ana${suffix}`);
    const former = await memberAt(`bo${suffix}`);
    await coachOf(f, 'bo', former, { current: false, email: `bo${suffix}` });
    // A parent with no staff login reads a child's reminder.
    const household = await factory('households', f.gymId, { email: `parent${suffix}` });
    const child = await memberAt(`child${suffix}`, { householdId: household.id, dateOfBirth: '2016-01-01' });
    // A coach login in another gym only is not staff here.
    const elsewhere = await memberAt(`uma${suffix}`);
    const other = await fixture();
    await coachOf(other, 'uma', await other.member(), { email: `uma${suffix}` });
    await day(f, '2026-05-11T15:00:00Z');
    const sent = new Map(f.email.messages.map(message => [message.to.toLowerCase(), message.text]));
    expect(sent.size).toBe(5);
    expect(sent.get(`kim${suffix}`)).toContain(`https://gym.example.invalid/admin/account?type=${typeId}`);
    for (const [address, memberId] of [[`ana${suffix}`, plain], [`bo${suffix}`, former], [`parent${suffix}`, child], [`uma${suffix}`, elsewhere]] as const)
      expect(sent.get(address)).toContain(`https://gym.example.invalid/portal/credentials?member=${memberId}&type=${typeId}`);
    // The account page offers the form for the type the link names.
    const own = await createCredentialSubmissionsService({ scope: db.forGym, clock: f.clock })
      .own({ gymId: f.gymId, userId: kim.userId, roles: ['coach'], timezone });
    expect(own.data.credentials.find(credential => credential.type.id === typeId)?.canSubmit).toBe(true);
  });

  it('prefer the profile with a login when two current profiles sit on one member', async () => {
    const f = await fixture(), license = await f.type({ name: 'Coaching license', holders: 'staff' });
    const profile = (memberId: string) => factory('staffProfiles', f.gymId, { userId: null, displayName: 'Old', memberId });
    // A cancelled member's record stays on the member; the older profile has no login, the newer one has.
    const left = await f.member({ email: 'left@example.invalid', status: 'cancelled' });
    await profile(left);
    const newer = await coachOf(f, 'newer', left);
    await f.record(license, { memberId: left, expiresOn: '2026-06-10' });
    // The record on the older profile itself.
    const active = await f.member({ email: 'active@example.invalid' });
    const older = await profile(active);
    const second = await coachOf(f, 'second', active);
    await f.record(license, { staffProfileId: older.id, expiresOn: '2026-06-10' });
    // A newer login without a staff role is no coach's: the member is reached as before.
    const gone = await f.member({ email: 'gone@example.invalid' });
    await profile(gone);
    await coachOf(f, 'gone', gone, { current: false });
    await f.record(license, { memberId: gone, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    expect(recipients(f)).toEqual(['gone@example.invalid', newer.email, second.email].sort());
    expect(await f.sends()).toHaveLength(3);
  });

  it('link only a type that takes submissions to the renewal form, and send the others to the desk', async () => {
    const f = await fixture(), online = await f.type({ allowsSelfSubmission: true }), desk = await f.type({ name: 'First aid' });
    const memberId = await f.member();
    await f.record(online, { memberId, expiresOn: '2026-06-10' });
    await f.record(desk, { memberId, expiresOn: '2026-06-10' });
    await day(f, '2026-05-11T15:00:00Z');
    const bySubject = new Map(f.email.messages.map(message => [message.subject.split(' expires')[0], message]));
    expect(bySubject.get('Governing body membership')!.text).toContain(`https://gym.example.invalid/portal/credentials?member=${memberId}&type=${online}`);
    const deskEmail = bySubject.get('First aid')!;
    expect(deskEmail.text).not.toContain('https://gym.example.invalid');
    expect(deskEmail.html).not.toContain('/portal');
  });

  it('a date moved earlier while a step\'s send is retrying gets that step once for the new date', async () => {
    const f = await fixture(), typeId = await f.type(), memberId = await f.member();
    const recordId = await f.record(typeId, { memberId, expiresOn: '2026-06-30' });
    const editExpiry = (id: string, expiresOn: string) =>
      db.forGym(f.gymId, tx => tx.update(credentialRecords).set({ expiresOn }).where(eq(credentialRecords.id, id)));
    f.email.respondNext(new DeliveryError('not_accepted', 'Refused'));
    await day(f, '2026-05-31T15:00:00Z');
    expect(f.email.messages).toHaveLength(0);
    // Staff move the date earlier before the retry: the retry is dropped and the step freed for the new date.
    await editExpiry(recordId, '2026-06-20');
    f.clock.set('2026-05-31T16:00:00Z');
    await drain(f.queue);
    expect(f.email.messages).toHaveLength(0);
    expect(await f.sends()).toHaveLength(0);
    for (const at of ['2026-05-31T17:00:00Z', '2026-06-01T15:00:00Z', '2026-06-13T15:00:00Z', '2026-06-20T15:00:00Z']) await day(f, at);
    expect(f.email.messages.map(message => message.subject)).toEqual(['Governing body membership expires on June 20, 2026',
      'Governing body membership expires on June 20, 2026', 'Governing body membership expires today']);
    expect((await f.sends()).map(send => send.step).sort((a, b) => a - b)).toEqual([0, 7, 30]);

    // An attempt that may have reached the holder keeps its step: a date moved before the retry never sends it again.
    const other = await f.member({ firstName: 'Ana', email: 'ana@example.invalid' });
    const otherRecord = await f.record(typeId, { memberId: other, expiresOn: '2026-07-31' });
    f.email.respondNext(new DeliveryError('unknown', 'Lost reply'));
    await day(f, '2026-07-01T15:00:00Z');
    await editExpiry(otherRecord, '2026-07-21');
    f.clock.set('2026-07-01T18:00:00Z');
    await drain(f.queue);
    await day(f, '2026-07-02T15:00:00Z');
    expect(f.email.messages.filter(message => message.to === 'ana@example.invalid')).toHaveLength(0);
    expect((await f.sends()).filter(send => send.recordId === otherRecord).map(send => send.step)).toEqual([30]);
  });

  it('send nothing for a restricted type, a type turned off, member emails off, or a gym without email settings', async () => {
    const f = await fixture();
    const restricted = await f.type({ name: 'Background check', holders: 'staff', restricted: true });
    const off = await f.type({ name: 'First aid', reminderDays: [], remindOnDay: false });
    const coach = await factory('staffProfiles', f.gymId, { displayName: 'Coach Sam' });
    await f.record(restricted, { staffProfileId: coach.id, expiresOn: '2026-06-10' });
    await f.record(off, { memberId: await f.member(), expiresOn: '2026-06-10' });
    for (const at of ['2026-05-11T15:00:00Z', '2026-06-03T15:00:00Z', '2026-06-10T15:00:00Z']) await day(f, at);
    expect(f.email.messages).toHaveLength(0);
    expect(await f.sends()).toHaveLength(0);

    // A step queued while on is dropped once the type turns its reminders off.
    const on = await f.type({ name: 'Insurance' });
    await f.record(on, { memberId: await f.member({ firstName: 'Ana', email: 'ana@example.invalid' }), expiresOn: '2026-07-10' });
    f.clock.set('2026-06-10T15:00:00Z');
    expect(await f.reminders.remind(f.gymId)).toBe(1);
    await db.forGym(f.gymId, tx => tx.update(credentialTypes).set({ reminderDays: [], remindOnDay: false }).where(eq(credentialTypes.id, on)));
    await drain(f.queue);
    expect(f.email.messages).toHaveLength(0);

    const quiet = await fixture({ memberEmails: false }), typeId = await quiet.type();
    await quiet.record(typeId, { memberId: await quiet.member(), expiresOn: '2026-06-10' });
    await day(quiet, '2026-05-11T15:00:00Z');
    expect(quiet.email.messages).toHaveLength(0);
    expect(await quiet.sends()).toHaveLength(0);

    const unready = await fixture(), unreadyType = await unready.type();
    await unready.record(unreadyType, { memberId: await unready.member(), expiresOn: '2026-06-10' });
    unready.noPrepare();
    await day(unready, '2026-05-11T15:00:00Z');
    expect(await unready.sends()).toHaveLength(0);
  });

  it('run as no-ops before the runtime configures them while nothing is turned on, and fail loudly once something is', async () => {
    const f = await fixture();
    const registered = createCredentialNoticeJobs(() => undefined, db.forGym);
    const scan = registered.find(job => job.id === credentialReminderScanJob)!;
    const context = { jobId: uuidv7(), gymId: f.gymId, timezone, attempt: 1, clock: f.clock };
    await expect(scan.handler({}, context)).resolves.toBeUndefined();
    await expect(registered.find(job => job.id === 'credentials.digest')!.handler({}, context)).resolves.toBeUndefined();
    await f.type();
    await expect(scan.handler({}, context)).rejects.toThrow('not configured');
  });
});

describe('the weekly staff digest', () => {
  async function digestFixture() {
    const f = await fixture();
    const profiles = new Map<string, string>();
    // Login addresses are unique across the install.
    const address = (role: string) => `${role}.${f.gymId.slice(-12)}@example.invalid`;
    for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const) {
      const user = await factory('authUser', f.gymId, { email: address(role) });
      await factory('staffRoles', f.gymId, { userId: user.id, role });
      profiles.set(role, (await factory('staffProfiles', f.gymId, { userId: user.id, displayName: `${role} user`,
        ...role === 'admin' ? { language: 'pt-BR' } : {} })).id);
    }
    const managers = ['admin', 'front_desk', 'owner'].map(address);
    return { ...f, coach: profiles.get('coach')!, admin: profiles.get('admin')!, address, managers };
  }

  it('lists what expires, lapsed, waits for review and coaches without a required credential, never a restricted type', async () => {
    const f = await digestFixture();
    await factory('credentialSettings', f.gymId, { staffDigest: true });
    const national = await f.type({ name: 'Governing body membership' });
    const check = await f.type({ name: 'Background check', holders: 'staff', restricted: true, reminderDays: [] , remindOnDay: false });
    await f.type({ name: 'Coaching certificate', holders: 'staff', requiredToCoach: 'all' });
    f.clock.set('2026-05-11T13:00:00Z');
    await f.record(national, { memberId: await f.member({ firstName: 'Ana', lastName: 'Silva' }), expiresOn: '2026-05-21' });
    await f.record(national, { memberId: await f.member({ firstName: 'Ben', lastName: 'Ode' }), expiresOn: '2026-05-06' });
    await f.record(national, { memberId: await f.member({ firstName: 'Cal', lastName: 'Ray' }), status: 'pending',
      createdAt: new Date('2026-05-09T15:00:00Z') });
    const renewed = await f.member({ firstName: 'Dee', lastName: 'Fox' });
    await f.record(national, { memberId: renewed, expiresOn: '2026-05-20' });
    await f.record(national, { memberId: renewed, expiresOn: '2027-05-20' });
    // Members who left are in no section: a cancelled one's lapse and pending record, an erased one's expiry.
    const left = await f.member({ firstName: 'Eve', lastName: 'Gone', status: 'cancelled' });
    await f.record(national, { memberId: left, expiresOn: '2026-05-01' });
    await f.record(national, { memberId: left, status: 'pending', createdAt: new Date('2026-05-08T15:00:00Z') });
    await f.record(national, { memberId: await f.member({ firstName: 'Fay', lastName: 'Erased', anonymizedAt: new Date('2026-05-02T00:00:00Z') }),
      expiresOn: '2026-05-25' });
    await f.record(check, { staffProfileId: f.coach, expiresOn: '2026-05-20' });
    await factory('classSessions', f.gymId, { name: 'Kids class', coachId: f.coach,
      startsAt: new Date('2026-05-13T22:00:00Z'), endsAt: new Date('2026-05-13T23:00:00Z') });
    await factory('classSessions', f.gymId, { name: 'Kids class', coachId: f.coach,
      startsAt: new Date('2026-05-20T22:00:00Z'), endsAt: new Date('2026-05-20T23:00:00Z') });
    // Beyond 14 days: not in it.
    await factory('classSessions', f.gymId, { name: 'Late class', coachId: f.admin,
      startsAt: new Date('2026-06-20T22:00:00Z'), endsAt: new Date('2026-06-20T23:00:00Z') });
    // A requirement on tagged classes only: the tagged class counts, the untagged one doesn't, and a credential that
    // lapses before the class doesn't cover it.
    const tagged = await f.type({ name: 'First aid', holders: 'staff', requiredToCoach: 'tags' });
    const tag = await factory('classTags', f.gymId, { name: 'Sparring' });
    await factory('credentialTypeClassTags', f.gymId, { typeId: tagged, tagId: tag.id });
    await f.record(tagged, { staffProfileId: f.admin, expiresOn: '2026-05-14' });
    const sparring = await factory('classSessions', f.gymId, { name: 'Sparring', coachId: f.admin,
      startsAt: new Date('2026-05-15T22:00:00Z'), endsAt: new Date('2026-05-15T23:00:00Z') });
    await factory('classSessionTags', f.gymId, { sessionId: sparring.id, tagId: tag.id });
    await factory('classSessions', f.gymId, { name: 'Open mat', coachId: f.coach,
      startsAt: new Date('2026-05-16T22:00:00Z'), endsAt: new Date('2026-05-16T23:00:00Z') });

    expect(await f.digest.send(f.gymId)).toBe(3);
    const sent = new Map(f.email.messages.map(message => [message.to, message]));
    expect([...sent.keys()].sort()).toEqual(f.managers);
    const text = sent.get(f.address('owner'))!.text;
    expect(sent.get(f.address('owner'))!.subject).toBe('Credentials for the week of May 11, 2026');
    expect(text).toContain('Ana Silva: Governing body membership, expires May 21, 2026');
    expect(text).toContain('Ben Ode: Governing body membership, expired May 6, 2026');
    expect(text).toContain('Cal Ray: Governing body membership, sent May 9, 2026');
    // The certificate is required for every class: the open mat counts too. The heading counts missing credentials, not coaches.
    expect(text).toContain('3 CREDENTIALS COACHES LACK FOR THEIR CLASSES');
    expect(text).toContain('coach user: Coaching certificate, needed for Kids class on May 13, 2026 and 3 classes in all');
    expect(text).toContain('admin user: Coaching certificate, needed for Sparring on May 15, 2026');
    expect(text).toContain('admin user: First aid, needed for Sparring on May 15, 2026');
    expect(text).not.toContain('coach user: First aid');
    expect(text).not.toContain('Dee Fox');
    expect(text).not.toContain('Eve Gone');
    expect(text).not.toContain('Fay Erased');
    expect(text).not.toContain('May 25, 2026');
    expect(text).not.toContain('Background check');
    expect(text).not.toContain('Late class');
    expect(sent.get(f.address('admin'))!.subject).toBe('Credenciais da semana de 11 de maio de 2026');

    // Once per address and week, however often it runs.
    f.clock.set('2026-05-13T13:00:00Z');
    expect(await f.digest.send(f.gymId)).toBe(0);
    expect(f.email.messages).toHaveLength(3);
  });

  it('goes on its Monday schedule only while turned on, and sends nothing when every section is empty', async () => {
    const f = await digestFixture();
    // Without reminders, so the daily scan's own schedule sends nothing here.
    const national = await f.type({ reminderDays: [], remindOnDay: false });
    await f.record(national, { memberId: await f.member(), expiresOn: '2026-05-21' });
    // Sunday: the schedule seeds its cursor; Monday 08:00 in the gym's zone is the next occurrence.
    f.clock.set('2026-05-10T15:00:00Z');
    await f.queue.scheduleDue();
    f.clock.set('2026-05-11T12:05:00Z');
    await f.queue.scheduleDue();
    await drain(f.queue);
    expect(f.email.messages).toHaveLength(0);

    await factory('credentialSettings', f.gymId, { staffDigest: true });
    f.clock.set('2026-05-18T12:05:00Z');
    await f.queue.scheduleDue();
    await drain(f.queue);
    expect(f.email.messages.map(message => message.to).sort()).toEqual(f.managers);

    const empty = await digestFixture();
    await factory('credentialSettings', empty.gymId, { staffDigest: true });
    await empty.type();
    expect(await empty.digest.send(empty.gymId)).toBe(0);
  });
});
