// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, households, invoices, leads, members, privateAvailabilityWindows, privateBookings, uuidv7, waiverSignatures } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { AppError } from '@plaingym/shared';
import { createApp } from '../../app.js';
import { authorize } from '../../areas/staff/auth.permissions.js';
import { createModuleSettings } from '../../areas/settings/module-settings.js';
import { createWaiversService } from '../../areas/waivers/waivers.js';
import { createWaiverDocumentDelivery } from '../../areas/waivers/document-delivery.js';
import { createPrivateCancellation } from '../../areas/privates/cancel.js';
import { bookingFixture, clearJobs, origin } from '../../areas/privates/booking.fixture.test-helper.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { demoSignaturePng } from '../../demo/seed/waivers-image.js';
import { createPublicPagesService } from './service.js';
import { createPublicRoutes } from './pages.routes.js';
import { createPublicPrivatesService, privatesContinuations, privatesVisitorCookie, privatesVisitors, publicPrivatesReceived } from './privates.js';
import { createPublicPrivatesRoutes } from './privates.routes.js';
import { createPublicIntakeCeiling } from '../../core/rate-limit-intake.js';
import type { SharedRateLimitStore } from '../../core/rate-limit.js';
import pagesText from '../../../../../locales/en/public/pages.json' with { type: 'json' };
import privatesText from '../../../../../locales/en/public/privates.json' with { type: 'json' };
import portuguesePrivates from '../../../../../locales/pt-BR/public/privates.json' with { type: 'json' };
import { createLanguageMiddleware, createOwnLanguageReader } from '../../core/language.js';
import { formatMoney } from '../../core/money.js';

const db = useTestDatabase(), png = demoSignaturePng();
beforeEach(() => clearJobs(db));
/** One key for every fixture, so a cookie one gym issued can be shown to another. */
const cookieKey = new Uint8Array(32).fill(3);
const paths = ['GET /privates', 'GET /api/public/privates/options', 'GET /api/public/privates/open-times', 'POST /api/public/privates/bookings',
  'GET /privates/return', 'GET /privates/released', 'POST /privates/release', 'GET /privates/cancel/abc', 'POST /privates/cancel/abc',
  'GET /privates/client.js'];

/**
 * The booking service's fixture (private lessons on, one type and instructor open all day, the synthetic Stripe transport)
 * with the public pages and `/privates` mounted as production does, the drop-in waiver review included.
 */
async function publicFixture(options: Parameters<typeof bookingFixture>[1] & { waivers?: boolean; templates?: number;
  reserveIntake?: ReturnType<typeof createPublicIntakeCeiling>; spoken?: { language: string; region: string } } = {}) {
  const f = await bookingFixture(db, options);
  await f.setRules({ privateWaiversRequired: options.waivers ?? false });
  const templates: { id: string; version: number }[] = [];
  for (let i = 0; i < (options.templates ?? 0); i++)
    templates.push(await f.factory('waiverTemplates', f.gymId, { name: `Terms ${i}`, body: 'Train safely.' }));
  const uploads = new FakeUploads(f.gymId, f.clock), uploadsFor = async () => uploads;
  const documentDelivery = createWaiverDocumentDelivery({ uploadsFor, clock: f.clock, key: new Uint8Array(32).fill(8), originFor: async () => origin });
  const waivers = createWaiversService({ scope: db.forGym, clock: f.clock, uploadsFor, documentDelivery });
  const notices: { kind: string; memberId: string }[] = [];
  const pages = createPublicPagesService({ scope: db.forGym, clock: f.clock, waivers, uploadsFor,
    notifyStaff: async (_gym, intake) => { notices.push(intake); }, ...(options.reserveIntake ? { reserveIntake: options.reserveIntake } : {}) });
  const cancellation = createPrivateCancellation({ scope: db.forGym, clock: f.clock, jobs: () => f.queue, payments: () => f.paymentService });
  const service = createPublicPrivatesService({ scope: db.forGym, clock: f.clock, pages, bookings: f.booking, cancelLinks: f.cancelLinks,
    cancel: cancellation.cancel, paymentsConfigured: async () => options.provider ?? true });
  const modules = new Set(['privates']), language = createLanguageMiddleware({ ownLanguage: createOwnLanguageReader(db.forGym) });
  const app = createApp({ skipSetup: true, clock: f.clock, authorize, origin, rateLimit: { limit: 10_000 },
    contributions: { routes: [...createPublicRoutes({ service: pages, stylesheet: async () => '' }),
      ...createPublicPrivatesRoutes({ service, continuations: privatesContinuations(cookieKey), visitors: privatesVisitors(cookieKey) })] },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: f.timezone, enabledModules: modules, ...options.spoken } }); await next(); },
    session: async (c, next) => { if (options.spoken) await language(c, next); else await next(); } });
  async function call(path: string, init: { method?: string; body?: unknown; raw?: string; cookie?: string | undefined } = {}) {
    const text = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    return app.request(origin + path, { method: init.method ?? 'GET', headers: { origin, ...(init.cookie ? { cookie: init.cookie } : {}),
      ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }) }, ...(text === undefined ? {} : { body: text }) });
  }
  const contact = { name: 'Alex Visitor', email: 'alex@example.invalid' };
  const student = { firstName: 'Alex', lastName: 'Visitor', dateOfBirth: '1990-01-02' };
  const request = (extra: Record<string, unknown> = {}) => ({ requestId: uuidv7(), lessonTypeId: f.type.id, instructorId: f.instructor.id,
    startsAt: f.startsAt().toISOString(), contact, member: student, pay: 'online', website: '', ...extra });
  /** The drop-in waiver review's images for every template (or those given), signed by the visitor. */
  async function signatures(people = { contact, member: student }, signed = templates) {
    const response = await call('/drop-in/signatures', { method: 'POST', body: { ...people, honeypot: '',
      signatures: templates.map(t => ({ templateId: t.id, templateVersion: t.version, pngBase64: png.toString('base64') })) } });
    expect(response.status, await response.clone().text()).toBe(200);
    const images = (await response.json() as { data: { templateId: string }[] }).data;
    return images.filter(image => signed.some(t => t.id === image.templateId))
      .map(image => ({ ...image, signer: { kind: 'self', name: 'Alex Visitor' }, consent: true }));
  }
  const book = (body: unknown, cookie?: string) => call('/api/public/privates/bookings', { method: 'POST', body, cookie });
  const cookieOf = (response: Response) => response.headers.get('set-cookie')?.split(';')[0];
  /** The visitor cookie a booking answer sets (name=value), if any. */
  const visitorCookieOf = (response: Response) => response.headers.getSetCookie().map(line => line.split(';')[0]!)
    .find(pair => pair.split('=')[0]!.replace(/^__Host-/, '') === privatesVisitorCookie);
  const people = () => db.forGym(f.gymId, async tx => ({ members: await tx.select().from(members), homes: await tx.select().from(households),
    leads: await tx.select().from(leads), signatures: await tx.select().from(waiverSignatures), audits: await tx.select().from(auditEvents) }));
  return { ...f, f, app, call, book, request, contact, student, signatures, cookieOf, visitorCookieOf, people, notices, modules, templates, service, pages };
}
type PublicFixture = Awaited<ReturnType<typeof publicFixture>>;
const visitorsOf = (state: Awaited<ReturnType<PublicFixture['people']>>) => state.members.filter(m => m.firstName === 'Alex');

describe('/privates while private lessons are off', () => {
  it('answers 404 on every path', async () => {
    const f = await publicFixture();
    f.modules.delete('privates');
    for (const entry of paths) {
      const [method, path] = entry.split(' ') as [string, string];
      const response = await f.call(path, method === 'POST' ? { method, body: f.request() } : {});
      expect(response.status, entry).toBe(404);
    }
    expect((await f.read()).bookings).toEqual([]);
  });
});

describe('the page and its open times', () => {
  it('lists the lesson types with each instructor\'s price and the open times with every free instructor', async () => {
    const f = await publicFixture();
    const page = await f.call('/privates');
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-store');
    const html = await page.text();
    expect(html).toContain('One-to-one (60 minutes)');
    expect(html).toContain('Ana Coach: $80.00');
    expect(html).toContain('src="/privates/client.js"');
    expect(html).toContain('class="theme-system"');
    const options = await (await f.call('/api/public/privates/options')).json() as { data: Record<string, unknown> };
    expect(options.data).toMatchObject({ state: 'open', timezone: f.timezone, pay: ['online'], waiversRequired: false,
      lessonTypes: [{ id: f.type.id, name: 'One-to-one', durationMinutes: 60, instructors: [{ instructorId: f.instructor.id, displayName: 'Ana Coach', price: '$80.00' }] }] });
    const date = f.startsAt().toISOString().slice(0, 10);
    const times = await (await f.call(`/api/public/privates/open-times?lessonTypeId=${f.type.id}&from=${date}&to=${date}`)).json() as { data: { startsAt: string }[] };
    expect(times.data.map(time => time.startsAt)).toContain(f.startsAt().toISOString());
    expect(times.data[0]).toMatchObject({ instructors: [{ displayName: 'Ana Coach', amountCents: 8000, currency: 'USD', price: '$80.00' }] });
  });

  it('gives the page script a zone every browser reads at a gym stored with an old zone name', async () => {
    const f = await publicFixture();
    await f.setRules({ timezone: 'IST' });
    expect(await (await f.call('/privates')).text()).toContain('data-timezone="Asia/Kolkata"');
  });

  it('shows a Portuguese gym\'s page in Portuguese, its prices in the gym\'s formats, and books in that language', async () => {
    const f = await publicFixture({ spoken: { language: 'pt-BR', region: 'BR' }, paymentMode: 'gym' });
    const price = formatMoney(8000, 'USD', 'pt-BR');
    expect(price).toContain(',00');
    const html = await (await f.call('/privates')).text();
    expect(html).toContain('<html lang="pt-BR"');
    expect(html).toContain(portuguesePrivates.title);
    expect(html).toContain('One-to-one (60 minutos)');
    expect(html).toContain(`Ana Coach: ${price}`);
    const options = await (await f.call('/api/public/privates/options')).json() as { data: unknown };
    expect(options.data).toMatchObject({ lessonTypes: [{ instructors: [{ price }] }] });
    // Without a switcher choice the visitor follows the gym; with one, the new record keeps it.
    const cookie = (await f.call('/privates?lang=pt-BR')).headers.getSetCookie().map(line => line.split(';')[0]!)
      .find(pair => pair.split('=')[0]!.replace(/^__Host-/, '') === 'lang');
    const booked = await f.book(f.request({ pay: 'gym' }), cookie);
    expect(booked.status, await booked.clone().text()).toBe(201);
    const state = await f.people();
    expect(visitorsOf(state).map(member => member.language)).toEqual(['pt-BR']);
    expect(state.leads.map(lead => lead.language)).toEqual(['pt-BR']);
  });

  it('says to ask at the gym with no lesson type that has an instructor with availability and no published contact', async () => {
    const f = await publicFixture();
    await db.forGym(f.gymId, tx => tx.delete(privateAvailabilityWindows));
    const html = await (await f.call('/privates')).text();
    expect(html).toContain('Private lessons cannot be booked online right now. Ask at the gym to book one.');
    expect(html).not.toContain('Contact the gym');
    expect((await (await f.call('/api/public/privates/options')).json() as { data: unknown }).data).toMatchObject({ state: 'unavailable', lessonTypes: [], pay: [] });
  });

  it('shows the sign-in text while only members book, and refuses open times and bookings with members_only', async () => {
    const f = await publicFixture();
    await f.setRules({ privateBookingAudience: 'members' });
    const html = await (await f.call('/privates')).text();
    expect(html).toContain('Sign in to the member portal to book a private lesson');
    expect(html).not.toContain('One-to-one');
    const date = f.startsAt().toISOString().slice(0, 10);
    const times = await f.call(`/api/public/privates/open-times?lessonTypeId=${f.type.id}&from=${date}&to=${date}`);
    expect(times.status).toBe(409);
    const response = await f.book(f.request());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { details: { reason: ['members_only'] } } });
    expect(visitorsOf(await f.people())).toEqual([]);
  });
});

it.each([['the published contact', true], ['no contact', false]] as const)('words a full intake on a lesson booking for %s', async (_, published) => {
  const f = await publicFixture({ reserveIntake: createPublicIntakeCeiling({ participants: 0 }) });
  if (published) {
    const settings = createModuleSettings({ scope: db.forGym }), { revision } = await settings.get(f.gymId, 'website');
    await settings.save({ gymId: f.gymId, actor: { kind: 'system' } }, 'website', revision, () => ({ value: { phone: '+1 (604) 555-0100' } }));
  }
  const reply = await f.book(f.request());
  expect(reply.status).toBe(429);
  expect(await reply.json()).toMatchObject({ error: { message: privatesText[published ? 'intakeLimited' : 'intakeLimitedInPerson'], details: { reason: ['intake_ceiling'] } } });
});

describe('waivers at booking', () => {
  it('refuses a booking missing one current waiver with waivers_required, holding nothing', async () => {
    const f = await publicFixture({ waivers: true, templates: 2 });
    expect(await (await f.call('/privates')).text()).toContain('data-waiver');
    const one = await f.signatures(undefined, [f.templates[0]!]);
    for (const waivers of [one, undefined]) {
      const response = await f.book(f.request(waivers ? { waivers } : {}));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { details: { reason: ['waivers_required'] } } });
    }
    expect((await f.read()).bookings).toEqual([]);
    const state = await f.people();
    expect(visitorsOf(state).map(m => m.status)).toEqual(['prospect']);
    expect(state.signatures).toEqual([]);
  });

  it('books once every waiver is signed: the person is a visitor, with no drop-in staff notice', async () => {
    const f = await publicFixture({ waivers: true, templates: 2 });
    const response = await f.book(f.request({ waivers: await f.signatures() }));
    expect(response.status, await response.clone().text()).toBe(201);
    expect((await response.json() as { data: unknown }).data).toMatchObject({ status: 'held', payment: 'checkout', lessonTypeName: 'One-to-one',
      instructorDisplayName: 'Ana Coach', amountCents: 8000, checkoutUrl: expect.stringMatching(/^https:/) });
    const state = await f.people(), [visitor] = visitorsOf(state);
    expect(visitor).toMatchObject({ status: 'visitor' });
    expect(state.signatures.filter(s => s.memberId === visitor!.id)).toHaveLength(2);
    expect(state.audits.filter(a => a.action === publicPrivatesReceived && a.targetId === visitor!.id)).toHaveLength(1);
    expect(f.notices).toEqual([]);
    expect((await f.read()).bookings).toMatchObject([{ memberId: visitor!.id, status: 'held', bookedByKind: 'public' }]);
    // The admission's lead becomes a private lesson lead as it becomes a visitor here, audited as a lead change.
    expect(state.leads).toMatchObject([{ memberId: visitor!.id, source: 'private_lesson', revision: 2 }]);
    expect(state.audits.filter(a => a.action === 'lead.updated' && a.targetId === state.leads[0]!.id))
      .toMatchObject([{ actorKind: 'system', before: { source: 'drop_in' }, after: { source: 'private_lesson' } }]);
  });

  it('refuses an admission whose signers are refused before admitting anything, so the corrected retry still books', async () => {
    // Room for exactly one participant, so an admission the refusal left behind would block the valid retry.
    const f = await publicFixture({ waivers: true, templates: 2, reserveIntake: createPublicIntakeCeiling({ participants: 1 }) });
    const admission = { contact: f.contact, member: f.student, honeypot: '',
      signatures: f.templates.map(t => ({ templateId: t.id, templateVersion: t.version, pngBase64: png.toString('base64') })) };
    const before = await f.people();
    const refused = await f.call('/drop-in/signatures', { method: 'POST', body: { ...admission,
      signers: [{ kind: 'self', name: `Alex${String.fromCodePoint(0x202e)}Visitor` }, { kind: 'self', name: 'Alex Visitor' }] } });
    expect(refused.status).toBe(400); expect(await refused.text()).toContain('Invalid signer');
    const after = await f.people();
    for (const table of ['members', 'homes', 'leads', 'signatures', 'audits'] as const) expect(after[table]).toHaveLength(before[table].length);
    const signers = [{ kind: 'self', name: 'Alex Visitor' }, { kind: 'self', name: 'Alex Visitor' }];
    const valid = await f.call('/drop-in/signatures', { method: 'POST', body: { ...admission, signers } });
    expect(valid.status, await valid.clone().text()).toBe(200);
    const images = (await valid.json() as { data: Record<string, unknown>[] }).data;
    const response = await f.book(f.request({ waivers: images.map((image, i) => ({ ...image, signer: signers[i], consent: true })) }));
    expect(response.status, await response.clone().text()).toBe(201);
  });

  it('refuses an admission with a self signer for a student who needs a guardian before admitting anything, so the guardian retry still books', async () => {
    // Room for exactly one participant, so an admission the refusal left behind would block the valid retry.
    const f = await publicFixture({ waivers: true, templates: 2, reserveIntake: createPublicIntakeCeiling({ participants: 1 }) });
    const member = { ...f.student, dateOfBirth: '2015-06-01' };
    const admission = { contact: f.contact, member, honeypot: '',
      signatures: f.templates.map(t => ({ templateId: t.id, templateVersion: t.version, pngBase64: png.toString('base64') })) };
    const before = await f.people();
    const refused = await f.call('/drop-in/signatures', { method: 'POST', body: { ...admission,
      signers: [{ kind: 'self', name: 'Alex Visitor' }, { kind: 'self', name: 'Alex Visitor' }] } });
    expect(refused.status).toBe(400); expect(await refused.text()).toContain('A guardian must sign for this member');
    const after = await f.people();
    for (const table of ['members', 'homes', 'leads', 'signatures', 'audits'] as const) expect(after[table]).toHaveLength(before[table].length);
    const signers = [0, 1].map(() => ({ kind: 'guardian', name: 'Parent', relationship: 'Mother' }));
    const valid = await f.call('/drop-in/signatures', { method: 'POST', body: { ...admission, signers } });
    expect(valid.status, await valid.clone().text()).toBe(200);
    const images = (await valid.json() as { data: Record<string, unknown>[] }).data;
    const response = await f.book(f.request({ member, waivers: images.map((image, i) => ({ ...image, signer: signers[i], consent: true })) }));
    expect(response.status, await response.clone().text()).toBe(201);
  });

  it('names the signer refusals on the private lesson page', async () => {
    const f = await publicFixture({ waivers: true, templates: 1 }), html = await (await f.call('/privates')).text();
    const escaped = (key: 'signerRefused' | 'guardianRequired') => pagesText[key].replaceAll('&', '&amp;').replaceAll("'", '&#39;');
    expect(html).toContain(`data-message="signerRefused">${escaped('signerRefused')}</span>`);
    expect(html).toContain(`data-message="guardianRequired">${escaped('guardianRequired')}</span>`);
  });

  it('keeps the source of an admission\'s lead that staff changed before the booking', async () => {
    const f = await publicFixture({ waivers: true, templates: 1 });
    const waivers = await f.signatures();
    await db.forGym(f.gymId, tx => tx.update(leads).set({ source: 'referral', revision: 2 }));
    expect((await f.book(f.request({ waivers }))).status).toBe(201);
    const state = await f.people();
    expect(state.leads).toMatchObject([{ memberId: visitorsOf(state)[0]!.id, source: 'referral', revision: 2 }]);
    expect(state.audits.filter(a => a.action === 'lead.updated')).toEqual([]);
  });

  it('books with no signature while waivers aren\'t asked for: a new prospect and a private_lesson lead', async () => {
    const f = await publicFixture({ templates: 1, paymentMode: 'gym' });
    expect(await (await f.call('/privates')).text()).not.toContain('data-waiver');
    const response = await f.book(f.request({ pay: 'gym' }));
    expect(response.status).toBe(201);
    const state = await f.people(), [visitor] = visitorsOf(state);
    expect(visitor).toMatchObject({ status: 'prospect', email: 'alex@example.invalid' });
    expect(state.signatures).toEqual([]);
    expect(state.leads).toMatchObject([{ memberId: visitor!.id, source: 'private_lesson' }]);
    expect(state.homes.filter(home => home.id === visitor!.householdId)).toMatchObject([{ name: 'Alex Visitor', email: 'alex@example.invalid' }]);
    expect(state.audits.filter(a => a.action === publicPrivatesReceived && a.targetId === visitor!.id)).toHaveLength(1);
  });
});

describe('booking', () => {
  it('gives one of two visitors booking the same instructor and time at once a held Checkout, and the other time_taken', async () => {
    const f = await publicFixture();
    const responses = await Promise.all(['one@example.invalid', 'two@example.invalid'].map(email =>
      f.book(f.request({ contact: { ...f.contact, email } }))));
    const bodies = await Promise.all(responses.map(async r => ({ status: r.status, body: await r.json() as { data?: { status: string; checkoutUrl: string }; error?: unknown } })));
    const won = bodies.filter(b => b.status === 201), lost = bodies.filter(b => b.status === 409);
    expect(won).toHaveLength(1); expect(lost).toHaveLength(1);
    expect(won[0]!.body.data).toMatchObject({ status: 'held', checkoutUrl: expect.stringMatching(/^https:/) });
    expect(lost[0]!.body.error).toMatchObject({ details: { reason: ['time_taken'] } });
    expect((await f.read()).bookings).toHaveLength(1);
    expect(f.sessions()).toHaveLength(1);
    // The page shows a refused time as taken.
    expect(await (await f.call('/privates')).text()).toContain('That time was just taken.');
  });

  it('gives a known email the same status, body and headers, and a new prospect household', async () => {
    const fresh = await publicFixture({ paymentMode: 'gym' }), known = await publicFixture({ paymentMode: 'gym' });
    const home = await known.factory('households', known.gymId, { name: 'Existing family', email: 'alex@example.invalid' });
    await known.factory('members', known.gymId, { householdId: home.id, firstName: 'Existing', status: 'active', email: 'alex@example.invalid' });
    const id = uuidv7();
    const [a, b] = await Promise.all([fresh, known].map(f => f.book(f.request({ requestId: id, pay: 'gym' }))));
    expect(b!.status).toBe(a!.status);
    expect(await b!.json()).toEqual(await a!.json());
    const headers = (r: Response) => [...r.headers.entries()].filter(([name]) => !['set-cookie', 'date', 'x-request-id'].includes(name));
    expect(headers(b!)).toEqual(headers(a!));
    expect(Boolean(b!.headers.get('set-cookie'))).toBe(Boolean(a!.headers.get('set-cookie')));
    const state = await known.people();
    expect(state.homes.filter(row => row.email === 'alex@example.invalid')).toHaveLength(2);
    expect(state.homes.find(row => row.id === home.id)).toMatchObject({ name: 'Existing family', revision: home.revision });
    const [visitor] = visitorsOf(state);
    expect(visitor!.householdId).not.toBe(home.id);
    expect((await known.read()).bookings).toMatchObject([{ memberId: visitor!.id }]);
  });

  it('returns the first booking for the same request, and refuses its ID for other details', async () => {
    const f = await publicFixture({ paymentMode: 'gym' }), body = f.request({ pay: 'gym' });
    expect((await f.book(body)).status).toBe(201);
    const again = await f.book(body);
    expect(again.status).toBe(200);
    expect((await again.json() as { data: unknown }).data).toMatchObject({ status: 'confirmed', payment: 'invoice' });
    expect(visitorsOf(await f.people())).toHaveLength(1);
    const other = await f.book({ ...body, contact: { ...f.contact, name: 'Someone Else' } });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: { details: { reason: ['request_id_reused'] } } });
    expect((await f.read()).bookings).toHaveLength(1);
  });

  it('refuses a filled website field and names with line breaks before anything is made', async () => {
    const f = await publicFixture();
    expect((await f.book(f.request({ website: 'https://spam.example' }))).status).toBe(400);
    expect((await f.book(f.request({ member: { ...f.student, firstName: 'Al\nex' } }))).status).toBe(400);
    expect(visitorsOf(await f.people())).toEqual([]);
  });

  it('books at the gym while billing isn\'t live in the online mode, and never starts a Checkout in the gym mode', async () => {
    const off = await publicFixture({ provider: false });
    const html = await (await off.call('/privates')).text();
    expect(html).toContain('Pay at the gym');
    expect(((await (await off.call('/api/public/privates/options')).json()) as { data: { pay: string[] } }).data.pay).toEqual(['gym']);
    const booked = await off.book(off.request({ pay: 'gym' }));
    expect(booked.status).toBe(201);
    expect((await booked.json() as { data: unknown }).data).toMatchObject({ status: 'confirmed', payment: 'invoice', checkoutUrl: null });
    expect((await off.read()).invoices).toMatchObject([{ status: 'open' }]);
    const page = await (await off.call('/privates/return', { cookie: off.cookieOf(booked) })).text();
    expect(page).toContain('Your private lesson is booked');
    expect(page).toContain('Pay at the gym');
    expect(off.sessions()).toEqual([]);

    const gym = await publicFixture({ paymentMode: 'gym' });
    const online = await gym.book(gym.request({ pay: 'online' }));
    expect(online.status).toBe(409);
    expect(await online.json()).toMatchObject({ error: { details: { reason: ['payment_mode'] } } });
    expect((await gym.book(gym.request({ pay: 'gym' }))).status).toBe(201);
    expect(gym.sessions()).toEqual([]);
  });

  it('refuses the eleventh submission in 15 minutes from one address with 429, and an oversized request with 413', async () => {
    const f = await publicFixture();
    for (let i = 0; i < 10; i++) expect((await f.book({})).status).toBe(400);
    expect((await f.book(f.request())).status).toBe(429);
    const g = await publicFixture();
    const large = await g.call('/api/public/privates/bookings', { method: 'POST', raw: JSON.stringify({ ...g.request(), padding: 'x'.repeat(1024 * 1024) }) });
    expect(large.status).toBe(413);
    expect(visitorsOf(await g.people())).toEqual([]);
  });
});

describe('one visitor record per visitor', () => {
  const later = (f: PublicFixture) => new Date(f.startsAt().getTime() + 2 * 3_600_000).toISOString();
  /** One prospect household, member, lead and intake audit for the visitor. */
  async function oneProspect(f: PublicFixture) {
    const state = await f.people(), visitors = visitorsOf(state);
    expect(visitors).toHaveLength(1);
    expect(state.homes.filter(home => home.email === f.contact.email)).toHaveLength(1);
    expect(state.leads.filter(lead => lead.memberId === visitors[0]!.id)).toMatchObject([{ source: 'private_lesson' }]);
    expect(state.leads).toHaveLength(1);
    expect(state.audits.filter(a => a.action === publicPrivatesReceived)).toHaveLength(1);
    return visitors[0]!;
  }

  it('gives a visitor who lost the time under the lock one prospect and lead when they book another time', async () => {
    const f = await publicFixture({ paymentMode: 'gym' }), service = f.booking(), real = service.book.bind(service);
    // Another booking takes the time after the page's open check passed, so the booking service refuses at the lock.
    vi.spyOn(service, 'book').mockImplementationOnce(async (...args) => {
      await real(f.staffContext, f.f.request({ pay: 'gym' }), { kind: 'staff' });
      return real(...args);
    });
    const lost = await f.book(f.request({ pay: 'gym' }));
    expect(lost.status).toBe(409);
    expect(await lost.json()).toMatchObject({ error: { details: { reason: ['time_taken'] } } });
    const cookie = f.visitorCookieOf(lost);
    expect(cookie).toBeTruthy();
    expect(lost.headers.getSetCookie().find(line => line.includes(privatesVisitorCookie))).toMatch(/HttpOnly/i);
    const first = await oneProspect(f);
    const booked = await f.book(f.request({ pay: 'gym', startsAt: later(f) }), cookie);
    expect(booked.status, await booked.clone().text()).toBe(201);
    expect(await oneProspect(f)).toMatchObject({ id: first.id });
    expect((await f.read()).bookings.filter(row => row.memberId === first.id)).toMatchObject([{ status: 'confirmed', bookedByKind: 'public' }]);
    // A booked answer ends the reference.
    expect(booked.headers.getSetCookie().find(line => line.includes(privatesVisitorCookie))).toMatch(/Max-Age=0/i);
  });

  it('gives a Checkout retry with a new request ID the same prospect', async () => {
    const f = await publicFixture();
    vi.spyOn(f.checkout, 'start').mockRejectedValueOnce(new Error('provider down'));
    const failed = await f.book(f.request());
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ error: { details: { reason: ['checkout_unavailable'] } } });
    const first = await oneProspect(f);
    const retried = await f.book(f.request(), f.visitorCookieOf(failed));
    expect(retried.status, await retried.clone().text()).toBe(201);
    expect((await retried.json() as { data: unknown }).data).toMatchObject({ status: 'held', checkoutUrl: expect.stringMatching(/^https:/) });
    expect(await oneProspect(f)).toMatchObject({ id: first.id });
    expect((await f.read()).bookings.map(row => [row.memberId, row.status])).toEqual(expect.arrayContaining([[first.id, 'released'], [first.id, 'held']]));
  });

  it('makes a new prospect for other details, a known email or another gym\'s reference, never reaching the named one', async () => {
    const f = await publicFixture();
    vi.spyOn(f.checkout, 'start').mockRejectedValueOnce(new Error('provider down'));
    const failed = await f.book(f.request()), cookie = f.visitorCookieOf(failed);
    const first = await oneProspect(f);
    // Other details with the reference: a new prospect, the named one untouched.
    const other = await f.book(f.request({ member: { ...f.student, firstName: 'Alexa' } }), cookie);
    expect(other.status).toBe(201);
    const state = await f.people();
    expect(state.members.filter(m => m.lastName === 'Visitor')).toHaveLength(2);
    expect(state.members.find(m => m.firstName === 'Alexa')!.householdId).not.toBe(first.householdId);
    expect(state.members.find(m => m.id === first.id)).toMatchObject({ firstName: 'Alex', revision: first.revision });
    // The same email with no reference: a new household, as for any visitor.
    const g = await publicFixture({ paymentMode: 'gym' });
    expect((await g.book(g.request({ pay: 'gym' }))).status).toBe(201);
    expect((await g.book(g.request({ pay: 'gym', startsAt: later(g) }))).status).toBe(201);
    expect((await g.people()).homes.filter(home => home.email === g.contact.email)).toHaveLength(2);
    // Another gym's reference (same key) names nothing there.
    const h = await publicFixture();
    expect((await h.book(h.request(), cookie)).status).toBe(201);
    expect(visitorsOf(await h.people())).toHaveLength(1);
    expect(visitorsOf(await h.people())[0]!.id).not.toBe(first.id);
  });

  it('makes one prospect and spends one intake participant for two requests sharing one request ID at once', async () => {
    // Neither reservation answers until both are asked for, so both requests passed the lookup outside the lock.
    let spent = 0, asked = 0, open = () => {};
    const both = new Promise<void>(resolve => { open = resolve; setTimeout(resolve, 5000).unref(); });
    const participants = (buckets: readonly { routeKey: string; amount: number }[]) =>
      buckets.find(bucket => bucket.routeKey === 'public.intake.participants')?.amount ?? 0;
    const store: SharedRateLimitStore = {
      async consume() { return { allowed: true, resetAt: 0 }; },
      async reserve({ now, buckets }) {
        spent += participants(buckets);
        if (++asked === 2) open();
        await both;
        return { allowed: true, resetAt: now + 1000 };
      },
      async release({ buckets }) { spent -= participants(buckets); },
    };
    const f = await publicFixture({ paymentMode: 'gym', reserveIntake: createPublicIntakeCeiling({ store }) }), body = f.request({ pay: 'gym' });
    const responses = await Promise.all([f.book(body), f.book(body)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 201]);
    expect(asked).toBe(2);
    expect(spent).toBe(1);
    await oneProspect(f);
    expect((await f.read()).bookings).toHaveLength(1);
  });

  it('makes a new prospect for a request ID whose earlier prospect staff erased or corrected, with no booking', async () => {
    for (const change of ['erased', 'corrected'] as const) {
      const f = await publicFixture({ paymentMode: 'gym' }), service = f.booking(), body = f.request({ pay: 'gym' });
      vi.spyOn(service, 'book').mockRejectedValueOnce(new AppError('unavailable', 'Booking is down'));
      expect((await f.book(body)).status).toBe(503);
      const first = await oneProspect(f);
      expect((await f.read()).bookings).toHaveLength(0);
      // Untouched, the earlier prospect still refuses other details under its request ID.
      const other = await f.book({ ...body, contact: { ...f.contact, name: 'Someone Else' } });
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({ error: { details: { reason: ['request_id_reused'] } } });
      await db.forGym(f.gymId, tx => tx.update(members).set(change === 'erased'
        ? { anonymizedAt: f.clock.now(), firstName: 'Erased', revision: first.revision + 1 }
        : { lastName: 'Visiter', revision: first.revision + 1 }).where(eq(members.id, first.id)));
      const retried = await f.book(body);
      expect(retried.status, `${change}: ${await retried.clone().text()}`).toBe(201);
      const made = (await f.people()).members.filter(m => m.firstName === 'Alex' && m.lastName === 'Visitor' && !m.anonymizedAt);
      expect(made).toHaveLength(1);
      expect(made[0]!.id).not.toBe(first.id);
      expect((await f.read()).bookings.map(row => row.memberId)).toEqual([made[0]!.id]);
      // The booking now holds the request ID, so the same request replays it.
      expect((await f.book(body)).status).toBe(200);
      expect((await f.people()).members.filter(m => m.lastName === 'Visitor' && !m.anonymizedAt)).toHaveLength(1);
    }
  });

  /** The public intake under one request ID (a visitor with the given last name), and a staff edit of a member. */
  function underOneId(f: PublicFixture) {
    const requestId = uuidv7();
    const make = (lastName: string) => f.pages.prospect(f.gymId, { contact: f.contact, member: { ...f.student, lastName } }, f.timezone,
      { action: publicPrivatesReceived, source: 'private_lesson', requestId });
    const edit = (id: string, values: Partial<typeof members.$inferInsert>) =>
      db.forGym(f.gymId, tx => tx.update(members).set(values).where(eq(members.id, id)));
    return { make, edit };
  }

  it('finds an earlier prospect for its current details under a request ID, however many prospects the ID made since', async () => {
    const f = await publicFixture({ paymentMode: 'gym' }), { make, edit } = underOneId(f);
    const first = await make('Visitor');
    await edit(first, { lastName: 'Visiter', revision: 2 });
    const made = [first];
    for (let i = 0; i < 11; i++) {
      f.clock.advance(1000);
      const id = await make('Visitor');
      expect(made).not.toContain(id);
      made.push(id);
      await edit(id, { lastName: `Changed${i}`, revision: 2 });
    }
    f.clock.advance(1000);
    expect(await make('Visiter')).toBe(first);
    const state = await f.people();
    expect(state.members.filter(m => m.firstName === 'Alex')).toHaveLength(12);
    expect(state.audits.filter(a => a.action === publicPrivatesReceived)).toHaveLength(12);
  });

  it('makes a new prospect for other details under a request ID once staff edited the earlier one, even keeping its details', async () => {
    const f = await publicFixture({ paymentMode: 'gym' }), { make, edit } = underOneId(f);
    const first = await make('Visitor');
    await expect(make('Other')).rejects.toMatchObject({ code: 'conflict', details: { reason: ['request_id_reused'] } });
    // An edit that keeps every detail the request is compared on.
    await edit(first, { revision: 2 });
    const second = await make('Other');
    expect(second).not.toBe(first);
    expect(await make('Visitor')).toBe(first);
    expect(await make('Other')).toBe(second);
  });
});

describe('the public pages\' footer', () => {
  it('links /privates while private lessons are on, and not once they\'re off', async () => {
    const f = await publicFixture();
    for (const path of ['/privates', '/trial', '/drop-in'])
      expect(await (await f.call(path)).text(), path).toContain('href="/privates"');
    f.modules.delete('privates');
    for (const path of ['/trial', '/drop-in'])
      expect(await (await f.call(path)).text(), path).not.toContain('href="/privates"');
  });
});

describe('the return, released and release pages', () => {
  it('shows confirming while the Checkout is open, then the booked lesson once paid', async () => {
    const f = await publicFixture();
    const booked = await f.book(f.request()), cookie = f.cookieOf(booked);
    expect(cookie).toMatch(/^plaingym_privates=v1\./);
    expect(booked.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    const waiting = await (await f.call('/privates/return', { cookie })).text();
    expect(waiting).toContain('data-privates-confirming');
    expect(waiting).toContain('Confirming your payment');
    const [session] = f.sessions();
    f.transport.completeCheckout(String(session!.id));
    await f.deliver('checkout.session.completed', String(session!.id)); await f.drain();
    const done = await (await f.call('/privates/return', { cookie })).text();
    expect(done).not.toContain('data-privates-confirming');
    expect(done).toContain('Your private lesson is booked');
    expect(done).toContain('Paid');
    expect(await (await f.call('/privates/return')).text()).toContain('No booking to show');
  });

  it('keeps the hold on the released page and frees it only on the visitor\'s own release', async () => {
    const f = await publicFixture();
    const booked = await f.book(f.request()), cookie = f.cookieOf(booked);
    const released = await (await f.call('/privates/released', { cookie })).text();
    expect(released).toContain('Release this time now');
    expect((await f.read()).bookings).toMatchObject([{ status: 'held' }]);
    const after = await f.call('/privates/release', { method: 'POST', cookie });
    expect(after.status).toBe(200);
    expect(await after.text()).toContain('This time was released');
    const state = await f.read();
    expect(state.bookings).toMatchObject([{ status: 'released' }]);
    expect(state.invoices).toMatchObject([{ status: 'void' }]);
    const date = f.startsAt().toISOString().slice(0, 10);
    const times = await (await f.call(`/api/public/privates/open-times?lessonTypeId=${f.type.id}&from=${date}&to=${date}`)).json() as { data: { startsAt: string }[] };
    expect(times.data.map(time => time.startsAt)).toContain(f.startsAt().toISOString());
    // Without its cookie the release names no booking.
    expect(await (await f.call('/privates/release', { method: 'POST' })).text()).toContain('No booking to show');
  });

  it('shows another gym nothing of a booking its cookie or cancel link names', async () => {
    const a = await publicFixture({ paymentMode: 'gym' }), b = await publicFixture({ paymentMode: 'gym' });
    const booked = await a.book(a.request({ pay: 'gym' })), [row] = (await a.read()).bookings;
    const page = await b.call('/privates/return', { cookie: a.cookieOf(booked) });
    expect(await page.text()).toContain('No booking to show');
    expect((await b.call('/privates/cancel/' + a.cancelLinks.sign(a.gymId, row!.id))).status).toBe(404);
    expect((await b.call('/privates/cancel/' + a.cancelLinks.sign(b.gymId, row!.id))).status).toBe(404);
    expect((await a.read()).bookings).toMatchObject([{ status: 'confirmed' }]);
  });
});

describe('the signed cancel link', () => {
  async function confirmed(f: PublicFixture, startsAt = f.startsAt()) {
    expect((await f.book(f.request({ pay: 'gym', startsAt: startsAt.toISOString() }))).status).toBe(201);
    const row = (await f.read()).bookings.find(b => b.startsAt.getTime() === startsAt.getTime())!;
    return { row, token: f.cancelLinks.sign(f.gymId, row.id) };
  }

  it('cancels its one booking before the cutoff, as its booker', async () => {
    const f = await publicFixture({ paymentMode: 'gym' });
    const { row, token } = await confirmed(f), other = await confirmed(f, f.startsAt(3));
    const offer = await f.call('/privates/cancel/' + token);
    expect(offer.status).toBe(200);
    expect(offer.headers.get('referrer-policy')).toBe('strict-origin');
    const html = await offer.text();
    expect(html).toContain('Cancel this lesson');
    expect(html).toContain('Ana Coach');
    const done = await f.call('/privates/cancel/' + token, { method: 'POST' });
    expect(done.status).toBe(200);
    const text = await done.text();
    expect(text).toContain('Your lesson is cancelled');
    expect(text).toContain('You no longer owe anything for it.');
    const state = await f.read();
    expect(state.bookings.find(b => b.id === row.id)).toMatchObject({ status: 'cancelled', cancelledByKind: 'booker', cancelReturned: true });
    expect(state.bookings.find(b => b.id === other.row.id)).toMatchObject({ status: 'confirmed' });
    const again = await f.call('/privates/cancel/' + token, { method: 'POST' });
    expect(again.status).toBe(409);
    expect(await again.text()).toContain('This lesson was cancelled');
  });

  it('offers no language switcher on the cancel answer, whose outcome no address shows again', async () => {
    const f = await publicFixture({ paymentMode: 'gym', spoken: { language: 'en', region: 'US' } });
    const { token } = await confirmed(f);
    expect(await (await f.call('/privates/cancel/' + token)).text()).toContain('?lang=pt-BR');
    const done = await (await f.call('/privates/cancel/' + token, { method: 'POST' })).text();
    expect(done).toContain('You no longer owe anything for it.');
    expect(done).not.toContain('?lang=');
  });

  it('names the fields of a refused booking, never the hidden one, and books nothing', async () => {
    const f = await publicFixture({ paymentMode: 'gym' });
    const refused = async (extra: Record<string, unknown>) => {
      const reply = await f.book(f.request({ pay: 'gym', ...extra }));
      expect(reply.status).toBe(400);
      return (await reply.json() as { error: { details?: unknown } }).error.details;
    };
    expect(await refused({ contact: { ...f.contact, email: 'alex@example' } })).toEqual({ fields: ['contact.email'] });
    expect(await refused({ member: { ...f.student, dateOfBirth: '2099-01-01' } })).toEqual({ fields: ['member.dateOfBirth'] });
    expect(await refused({ website: 'bot' })).toBeUndefined();
    expect((await f.read()).bookings).toEqual([]);
  });

  it('says a lesson paid at the gym in cash comes back, never that it is refunded in full', async () => {
    const f = await publicFixture({ paymentMode: 'gym' });
    const { row, token } = await confirmed(f);
    const [invoice] = await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, row.invoiceId!)));
    await f.paymentService.manualPayment(f.staffContext, row.invoiceId!, { amountCents: invoice!.amountCents, currency: invoice!.currency, method: 'cash',
      reference: null, paidAt: f.clock.now().toISOString() });
    const offer = await (await f.call('/privates/cancel/' + token)).text();
    expect(offer).toContain('any payment for it comes back');
    expect(offer).not.toContain('refunded in full');
    const done = await f.call('/privates/cancel/' + token, { method: 'POST' });
    expect(done.status).toBe(200);
    const text = await done.text();
    expect(text).toContain('Any payment for it comes back.');
    expect(text).not.toContain('refunded in full');
    // The cash stays recorded as paid: the gym hands it back.
    expect((await f.read()).bookings.find(b => b.id === row.id)).toMatchObject({ status: 'cancelled', cancelReturned: true });
  });

  it('refuses after the cutoff, saying to ask at a gym that published no contact details', async () => {
    const f = await publicFixture({ paymentMode: 'gym' });
    const { row, token } = await confirmed(f);
    f.clock.set(new Date(f.startsAt().getTime() - 23 * 3_600_000));
    expect(await (await f.call('/privates/cancel/' + token)).text()).toContain('Ask at the gym to change this lesson.');
    const refused = await f.call('/privates/cancel/' + token, { method: 'POST' });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('Ask at the gym to change this lesson.');
    expect((await f.read()).bookings.find(b => b.id === row.id)).toMatchObject({ status: 'confirmed' });
  });

  it('answers 404 to a tampered token and to a token of a booking this page didn\'t make', async () => {
    const f = await publicFixture({ paymentMode: 'gym' });
    const { row, token } = await confirmed(f);
    const tampered = token.slice(0, -2) + (token.endsWith('AA') ? 'AQ' : 'AA');
    const staff = await f.booking().book(f.staffContext, f.f.request({ startsAt: f.startsAt(4).toISOString() }), { kind: 'staff' });
    for (const candidate of [tampered, 'not-a-token', f.cancelLinks.sign(f.gymId, staff.booking.id), f.cancelLinks.sign(f.gymId, uuidv7())]) {
      expect((await f.call('/privates/cancel/' + candidate)).status, candidate).toBe(404);
      expect((await f.call('/privates/cancel/' + candidate, { method: 'POST' })).status, candidate).toBe(404);
    }
    const state = await db.forGym(f.gymId, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, row.id)));
    expect(state).toMatchObject([{ status: 'confirmed' }]);
    expect((await f.read()).bookings.find(b => b.id === staff.booking.id)).toMatchObject({ status: 'confirmed' });
  });
});

describe('the drop-in page', () => {
  it('still answers as before through the extracted admission', async () => {
    const f = await publicFixture({ templates: 1 });
    const people = { contact: { name: 'Drop In', email: 'drop@example.invalid' }, member: { firstName: 'Drop', lastName: 'In', dateOfBirth: '1990-01-02' } };
    const waivers = (await f.signatures(people)).map(w => ({ ...w, signer: { kind: 'self', name: 'Drop In' } }));
    const response = await f.call('/api/public/drop-in', { method: 'POST', body: { ...people, honeypot: '', waivers } });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(f.notices).toMatchObject([{ kind: 'drop-in' }]);
    const state = await f.people();
    expect(state.members.find(m => m.firstName === 'Drop')).toMatchObject({ status: 'visitor' });
    expect(state.audits.some(a => a.action === 'public.drop_in.received')).toBe(true);
  });
});
