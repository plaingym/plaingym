// SPDX-License-Identifier: AGPL-3.0-only
// Booking notices are written for their reader: the reader's own language, else the gym's, whatever the job runs in.
import { describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { personLocale, withLocale } from '../../core/language.js';
import { createServerRegistry } from '../../core/registry.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createSmsPhoneDigest, FakeSms } from '../../infra/sms/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createBookingService } from './bookings.js';
import { createBookingDelivery } from './bookings.delivery.js';
import { createBookingJobs } from './bookings.jobs.js';

const db = useTestDatabase(), factory = createFactories(db);
const startsAt = new Date('2026-11-11T00:30:00Z'), timezone = 'America/New_York';

/** `lead`: the language the member's lead chose on a public form. */
interface Person { language: string | null; ownContact?: boolean; lead?: string }
/** A one-place class booked by the first member, with the second waiting. */
async function fixture(gym: { language: string; region: string | null }, people: [Person, Person]) {
  const gymId = uuidv7(), clock = new TestClock('2026-11-10T12:00:00Z');
  await factory('gyms', gymId, { name: 'Cedar Gym', settings: { address: { country: 'US' } }, timezone,
    memberEmailsEnabled: true, memberSmsEnabled: true, ...gym });
  const user = await factory('authUser', gymId);
  const session = await factory('classSessions', gymId, { name: 'Evening practice', capacity: 1, startsAt,
    endsAt: new Date('2026-11-11T01:30:00Z') });
  const options = { scope: db.forGym, clock }, service = createBookingService(options);
  const actor = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const members: { id: string; email: string; phone: string; bookingId: string }[] = [];
  for (const [index, person] of people.entries()) {
    const email = `reader${index}@example.test`, phone = `+1202555012${index + 3}`;
    const own = person.ownContact ?? true;
    const contact = { phone, phoneE164: phone, smsNoticesConsentAt: clock.now(), smsNoticesConsentSource: 'staff' as const };
    const home = await factory('households', gymId, { email, ...(own ? {} : contact) });
    // A member without contacts of their own is read for by the adult at the household's address.
    if (!own) await factory('members', gymId, { householdId: home.id, firstName: 'Ana', email, language: person.language, status: 'active' });
    const member = await factory('members', gymId, { householdId: home.id, firstName: 'Mia', lastName: 'Rivera', status: 'active',
      ...(own ? { email, language: person.language, ...contact } : { email: null, language: null }) });
    if (person.lead) await factory('leads', gymId, { memberId: member.id, language: person.lead });
    const { booking } = await service.book(actor, { memberId: member.id, sessionId: session.id, allowWaitlist: true });
    members.push({ id: member.id, email, phone, bookingId: booking.id });
  }
  const email = new FakeEmail(), sms = new FakeSms(), jobs = new FakeJobs(clock);
  const resolver = { resolve: vi.fn(async (id: string) => ({ gymId: id, name: 'Cedar Gym', sms })),
    status: async () => ({ source: 'gym' as const, unreadable: false }), configured: async () => true };
  const delivery = createBookingDelivery({ ...options, jobs, settings: createGymSettingsAccessor({ scope: db.forGym }),
    mailer: async () => email, sms: { resolver, phoneDigest: createSmsPhoneDigest('booking-language-test') } });
  createServerRegistry({ jobs: createBookingJobs(() => delivery) }).registerJobs(jobs, new Set());
  /** Staff cancel the first booking and tell its member; the waiting member is promoted and told. */
  async function cancelFirst() {
    await service.cancel(actor, members[0]!.bookingId, undefined, { channels: ['email', 'sms'], note: '', enqueue: delivery.enqueueCancelNotice });
    for (let n = 0; n < 20 && await jobs.runNext(); n++);
  }
  const to = (index: number) => ({ mail: email.messages.find(message => message.to === members[index]!.email)!,
    text: sms.messages.find(message => message.to === members[index]!.phone)! });
  return { members, email, sms, cancelFirst, cancelled: () => to(0), promoted: () => to(1) };
}

const date = (locale: string, style: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { ...style, timeZone: timezone }).format(startsAt);
const time = (locale: string) => date(locale, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
/** Plain-text alternatives wrap long lines. */
const flat = (text: string) => text.replace(/\s+/g, ' ');

describe('booking notice language', () => {
  it.each([
    ['their own email and phone', true],
    ['their household’s', false],
  ])('writes in Portuguese for a pt-BR reader at an English gym, by %s', async (_name, ownContact) => {
    const f = await fixture({ language: 'en', region: null }, [{ language: 'pt-BR', ownContact }, { language: 'pt-BR', ownContact }]);
    await f.cancelFirst();
    const { mail, text } = f.cancelled();
    expect(mail.subject).toBe('Reserva cancelada: Evening practice');
    expect(flat(mail.text)).toContain(flat(`A academia cancelou uma reserva ou vaga na lista de espera de Evening practice em ${date('pt-BR', { dateStyle: 'medium' })} às ${time('pt-BR')}.`));
    expect(mail.html).toContain('lang="pt-BR"');
    expect(text.body).toContain(`A academia cancelou a reserva ou vaga na lista de espera de Mia Rivera em Evening practice em ${date('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })} às ${time('pt-BR')}.`);
    const promotion = f.promoted();
    expect(promotion.mail.subject).toBe('Sua vaga em Evening practice está confirmada');
    expect(flat(promotion.mail.text)).toContain(flat(date('pt-BR', { dateStyle: 'full', timeStyle: 'short' })));
    expect(promotion.mail.text).toContain('Aluno confirmado: Mia Rivera');
    expect(promotion.text.body).toContain('está confirmada para Mia Rivera.');
  });

  it('writes in English for an English reader at a Portuguese gym, with the gym country’s formats', async () => {
    const f = await fixture({ language: 'pt-BR', region: 'BR' }, [{ language: 'en' }, { language: 'en' }]);
    // Even a caller showing Portuguese never writes another person's notice in it.
    await withLocale(personLocale('pt-BR', { language: 'pt-BR', region: 'BR' }), () => f.cancelFirst());
    const { mail, text } = f.cancelled();
    expect(mail.subject).toBe('Booking cancelled: Evening practice');
    expect(flat(mail.text)).toContain(flat(`on ${date('en-BR', { dateStyle: 'medium' })} at ${time('en-BR')} has been cancelled by the gym.`));
    expect(text.body).toContain('has been cancelled by the gym.');
    const promotion = f.promoted();
    expect(promotion.mail.subject).toBe('Your place in Evening practice is confirmed');
    expect(promotion.text.body).toContain('is confirmed for Mia Rivera.');
  });

  it('writes in the language a member’s lead chose when the member has none of their own', async () => {
    const f = await fixture({ language: 'en', region: null }, [{ language: null, lead: 'pt-BR' }, { language: null, lead: 'pt-BR' }]);
    await f.cancelFirst();
    const { mail, text } = f.cancelled();
    expect(mail.subject).toBe('Reserva cancelada: Evening practice');
    expect(text.body).toContain('A academia cancelou a reserva ou vaga na lista de espera de Mia Rivera');
    const promotion = f.promoted();
    expect(promotion.mail.subject).toBe('Sua vaga em Evening practice está confirmada');
    expect(promotion.text.body).toContain('está confirmada para Mia Rivera.');
  });

  it('follows the gym for a reader with no language of their own', async () => {
    const f = await fixture({ language: 'pt-BR', region: 'BR' }, [{ language: null }, { language: null }]);
    await f.cancelFirst();
    expect(f.cancelled().mail.subject).toBe('Reserva cancelada: Evening practice');
    expect(f.promoted().text.body).toContain('está confirmada para Mia Rivera.');
  });
});
