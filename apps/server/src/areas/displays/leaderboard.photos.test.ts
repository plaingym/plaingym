// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { displayPagePath, leaderboardStyles } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { setLogSink } from '../../core/log.js';
import { TestClock } from '../../core/clock.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { createLeaderboardSettingsService } from './leaderboard.js';
import { createPhotoWarningLimit, leaderboardPhotoWarnEveryMs, leaderboardPhotoWindowMs, type LeaderboardPhotoUploads }
  from './leaderboard.photos.js';
import { createLeaderboardRoutes } from './leaderboard.routes.js';
import { createDisplayLinkService, createDisplayMiddleware } from './link.js';

// Wednesday 2 December 2026, 12:00 in Los Angeles: the week started Monday 30 November at 08:00 UTC.
const timezone = 'America/Los_Angeles', now = '2026-12-02T20:00:00Z';
const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock(now);
const links = createDisplayLinkService({ scope: db.forGym, clock });
const settings = createLeaderboardSettingsService({ scope: db.forGym, clock });
const stores = new Map<string, FakeUploads>();
const store = (gymId: string) => { let uploads = stores.get(gymId); if (!uploads) stores.set(gymId, uploads = new FakeUploads(gymId, clock)); return uploads; };
const uploadsFor = async (gymId: string) => store(gymId);

async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym', timezone });
  const user = await factory('authUser', gymId);
  return { gymId, user };
}
type Gym = Awaited<ReturnType<typeof gym>>;
const context = (g: Gym) => ({ gymId: g.gymId, actor: { kind: 'user' as const, userId: g.user.id } });
async function member(g: Gym, fields: { firstName: string; lastName: string; dateOfBirth?: string; checkins?: number } ) {
  const household = await factory('households', g.gymId);
  const row = await factory('members', g.gymId, { status: 'active', dateOfBirth: fields.dateOfBirth ?? '1990-05-01', firstName: fields.firstName,
    lastName: fields.lastName, householdId: String(household.id) });
  const id = String(row.id);
  for (let index = 0; index < (fields.checkins ?? 1); index++)
    await factory('attendances', g.gymId, { memberId: id, occurredAt: new Date(Date.parse(now) - (index + 1) * 60_000), source: 'kiosk' });
  return { id, householdId: String(household.id) };
}
/** Stores a photo for the member, as the member photo upload does, and sets their opt-in. */
async function photo(g: Gym, memberId: string, optIn = true, bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3])) {
  const key = `${g.gymId}/members/${memberId}/${uuidv7()}`;
  await store(g.gymId).put(key, bytes, 'image/webp');
  await set(g, memberId, { photoKey: key, leaderboardPhoto: optIn });
  return key;
}
const set = (g: Gym, memberId: string, values: Partial<typeof members.$inferInsert>) =>
  db.forGym(g.gymId, (tx) => tx.update(members).set(values).where(eq(members.id, memberId)));
async function board(g: Gym, options: { includeMinors?: boolean; showPhotos?: boolean } = {}) {
  const current = await settings.read(g.gymId);
  return settings.update(context(g), { enabled: true, includeMinors: options.includeMinors ?? false, style: current.style,
    showPhotos: options.showPhotos ?? true, revision: current.revision });
}
async function linkOf(g: Gym) {
  return (await links.create(context(g), { revision: (await links.read(g.gymId)).revision })).link!.token;
}
function server(g: Gym, options: { uploads?: boolean; at?: TestClock; uploadsFor?: LeaderboardPhotoUploads } = {}) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: g.gymId, timezone, enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock: options.at ?? clock,
      requestId: 'leaderboard-photos-test', clientIp: '203.0.113.9' });
    await next();
  });
  app.onError(errorHandler);
  const access = createDisplayMiddleware({ links, store: () => undefined, limit: 1000 });
  const routes = createLeaderboardRoutes({ access, scope: db.forGym, clock, settings,
    ...(options.uploads === false ? {} : { uploadsFor: options.uploadsFor ?? uploadsFor }) });
  createServerRegistry({ routes }).mount(app, authorize, () => new Set());
  return app;
}
const page = async (app: OpenAPIHono<RequestEnvironment>, token: string) => {
  const response = await app.request(displayPagePath(token, 'leaderboard'));
  expect(response.status).toBe(200);
  return response.text();
};
/** Each place's name and the photo path its avatar shows, or null for initials. */
function avatars(html: string): Record<string, string | null> {
  const entries: Record<string, string | null> = {};
  for (const item of html.split('data-place=').slice(1)) {
    const name = /(\p{Lu}\p{Ll}+ \p{Lu}\.)/u.exec(item)![1]!, src = /<img src="([^"]+)"/.exec(item.split('</li>')[0]!)?.[1] ?? null;
    entries[name] = src;
  }
  return entries;
}
const photoPath = /^\/display\/[A-Za-z0-9_-]{43}\/leaderboard\/photos\/[A-Za-z0-9_-]{43}$/;

describe('photos on the leaderboard', () => {
  it('show only for a member with a photo and the opt-in while the switch is on, and initials otherwise', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await board(g);
    const ana = await member(g, { firstName: 'Ana', lastName: 'Silva', checkins: 4 });
    const ben = await member(g, { firstName: 'Ben', lastName: 'Okafor', checkins: 3 });
    await member(g, { firstName: 'Cal', lastName: 'Dunn', checkins: 2 });
    await photo(g, ana.id);
    await photo(g, ben.id, false);
    // Cal opted in without a photo.
    const shown = avatars(await page(app, token));
    expect(shown['Ana S.']).toMatch(photoPath);
    expect(shown['Ben O.']).toBeNull();
    expect(shown['Cal D.']).toBeNull();
    const html = await page(app, token);
    expect(html).toMatch(/data-avatar=""[^>]*>BO</);
    const served = await app.request(shown['Ana S.']!);
    expect(served.status).toBe(200);
    expect(served.headers.get('Content-Type')).toBe('image/webp');
    expect(served.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(served.headers.get('Cache-Control')).toBe('no-store');
    expect(served.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(served.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3]));

    // The switch off: initials for everyone at the next read, and the photo's reference is not found.
    await board(g, { showPhotos: false });
    expect(avatars(await page(app, token))['Ana S.']).toBeNull();
    expect((await app.request(shown['Ana S.']!)).status).toBe(404);
    // Without the gym's uploads, no photo shows.
    await board(g, { showPhotos: true });
    expect(avatars(await page(server(g, { uploads: false }), token))['Ana S.']).toBeNull();
    expect((await server(g, { uploads: false }).request(shown['Ana S.']!)).status).toBe(404);
    expect((await app.request(shown['Ana S.']!)).status).toBe(200);
  });

  it('shows an under-18 member\'s photo the payer opted in when the gym includes under-18s', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await board(g);
    const kai = await member(g, { firstName: 'Kai', lastName: 'Nakamura', dateOfBirth: '2014-02-02', checkins: 2 });
    await photo(g, kai.id);
    expect(avatars(await page(app, token))['Kai N.']).toBeUndefined();
    await board(g, { includeMinors: true });
    const src = avatars(await page(app, token))['Kai N.'];
    expect(src).toMatch(photoPath);
    expect((await app.request(src!)).status).toBe(200);
    // Under-18s left out again: the reference stops answering.
    await board(g, { includeMinors: false });
    expect((await app.request(src!)).status).toBe(404);
  });

  it('never puts a member ID, last name or storage key on the page in any style, photos included', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await board(g, { includeMinors: true });
    const people = [await member(g, { firstName: 'Rosa', lastName: 'Quintana-Secretname', checkins: 3 }),
      await member(g, { firstName: 'Ty', lastName: 'Brooks', checkins: 2 }),
      await member(g, { firstName: 'Kai', lastName: 'Nakamura', dateOfBirth: '2012-02-02', checkins: 1 })];
    const keys = [];
    for (const person of people) keys.push(await photo(g, person.id));
    for (const style of leaderboardStyles) {
      const current = await settings.read(g.gymId);
      await settings.update(context(g), { ...current, style });
      const html = await page(app, token);
      if (style !== 'pulse') expect(Object.values(avatars(html)).filter(Boolean), style).toHaveLength(3);
      for (const secret of ['Quintana', 'Secretname', 'Brooks', 'Nakamura', '/members/', g.gymId, ...keys,
        ...people.flatMap((person) => [person.id, person.householdId])])
        expect(html, style + ': ' + secret).not.toContain(secret);
    }
  });

  it('drops a photo at the next read once the member opts out, is hidden, removes it or leaves the board, and its old reference is not found', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await board(g);
    const people = await Promise.all(['Ana', 'Ben', 'Cal', 'Dee', 'Eve'].map(async (firstName, index) => {
      const person = await member(g, { firstName, lastName: 'Ölund', checkins: 5 - index });
      await photo(g, person.id);
      return person;
    }));
    const [ana, ben, cal, dee] = [people[0]!, people[1]!, people[2]!, people[3]!];
    const before = avatars(await page(app, token));
    for (const name of ['Ana Ö.', 'Ben Ö.', 'Cal Ö.', 'Dee Ö.', 'Eve Ö.']) {
      expect(before[name], name).toMatch(photoPath);
      expect((await app.request(before[name]!)).status, name).toBe(200);
    }
    await set(g, ana.id, { leaderboardPhoto: false });
    await set(g, ben.id, { leaderboardHidden: true });
    await set(g, cal.id, { photoKey: null });
    // A new photo makes a new reference; the old photo's is not found.
    await photo(g, dee.id);
    // Eve (1 check-in) is pushed off the board by seven members with 2: with Ana, Cal and Dee they fill the ten places.
    for (let index = 0; index < 7; index++) await member(g, { firstName: 'Zed', lastName: 'Ölund', checkins: 2 });
    const after = avatars(await page(app, token));
    expect(after['Ana Ö.']).toBeNull();
    expect(after['Ben Ö.']).toBeUndefined();
    expect(after['Cal Ö.']).toBeNull();
    expect(after['Eve Ö.']).toBeUndefined();
    expect(after['Dee Ö.']).toMatch(photoPath);
    expect(after['Dee Ö.']).not.toBe(before['Dee Ö.']);
    expect((await app.request(after['Dee Ö.']!)).status).toBe(200);
    for (const name of ['Ana Ö.', 'Ben Ö.', 'Cal Ö.', 'Dee Ö.', 'Eve Ö.']) expect((await app.request(before[name]!)).status, name).toBe(404);
  });

  it('answers a reference for about an hour after the read, and never for a stored object that is gone or not an image', async () => {
    const g = await gym(), token = await linkOf(g), at = new TestClock(now), app = server(g, { at });
    await board(g);
    const ana = await member(g, { firstName: 'Ana', lastName: 'Silva', checkins: 2 });
    const key = await photo(g, ana.id);
    const src = avatars(await page(app, token))['Ana S.']!;
    at.advance(leaderboardPhotoWindowMs);
    expect((await app.request(src)).status).toBe(200);
    // A read in the new hour gets a new reference.
    expect(avatars(await page(app, token))['Ana S.']).not.toBe(src);
    at.advance(leaderboardPhotoWindowMs);
    expect((await app.request(src)).status).toBe(404);
    at.set(now);
    // Malformed references are not found either.
    for (const reference of ['short', 'A'.repeat(43), src.split('/').pop()!.slice(0, -1) + '!'])
      expect((await app.request(displayPagePath(token, 'leaderboardPhoto', reference))).status, reference).toBe(404);
    await store(g.gymId).markDeleted(key);
    expect((await app.request(src)).status).toBe(404);
    // A stored object that isn't an image is never served.
    const text = `${g.gymId}/members/${ana.id}/${uuidv7()}`;
    await store(g.gymId).put(text, new TextEncoder().encode('<script>'), 'text/html');
    await set(g, ana.id, { photoKey: text });
    const html = avatars(await page(app, token))['Ana S.']!;
    expect((await app.request(html)).status).toBe(404);
    // An image in the gym's uploads that isn't the member's own photo is never served either.
    const other = `${g.gymId}/documents/${uuidv7()}`;
    await store(g.gymId).put(other, new Uint8Array([3, 3, 3]), 'image/png');
    await set(g, ana.id, { photoKey: other });
    const elsewhere = avatars(await page(app, token))['Ana S.']!;
    expect((await app.request(elsewhere)).status).toBe(404);
  });

  it('never answers gym A\'s reference under gym B\'s link, and gym B\'s board never shows gym A\'s photos', async () => {
    const a = await gym(), b = await gym(), tokenA = await linkOf(a), tokenB = await linkOf(b);
    await board(a); await board(b);
    const home = await member(a, { firstName: 'Home', lastName: 'Hall', checkins: 2 });
    const away = await member(b, { firstName: 'Away', lastName: 'Arch', checkins: 3 });
    await photo(a, home.id, true, new Uint8Array([1, 1, 1]));
    await photo(b, away.id, true, new Uint8Array([2, 2, 2]));
    const srcA = avatars(await page(server(a), tokenA))['Home H.']!, boardB = avatars(await page(server(b), tokenB));
    expect(Object.keys(boardB)).toEqual(['Away A.']);
    expect(new Uint8Array(await (await server(b).request(boardB['Away A.']!)).arrayBuffer())).toEqual(new Uint8Array([2, 2, 2]));
    const reference = srcA.split('/').pop()!;
    // Gym A's reference under gym B's link at gym B's host, and gym B's token at gym A's host.
    expect((await server(b).request(displayPagePath(tokenB, 'leaderboardPhoto', reference))).status).toBe(404);
    expect((await server(a).request(displayPagePath(tokenB, 'leaderboardPhoto', reference))).status).toBe(404);
    // Gym A's whole path at gym B's host.
    expect((await server(b).request(srcA)).status).toBe(404);
    // A photo key outside the gym's own prefix is never read, even for an entry of the gym's board.
    await set(b, away.id, { photoKey: (await store(a.gymId).list(a.gymId + '/members/'))[0]!.key });
    const crossed = avatars(await page(server(b), tokenB))['Away A.']!;
    expect((await server(b).request(crossed)).status).toBe(404);
  });

  it('draws the initials under each photo, and answers not found for a photo whose stored object is missing', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await board(g);
    const ana = await member(g, { firstName: 'Ana', lastName: 'Silva', checkins: 2 });
    // The member record names a photo the gym's uploads no longer hold.
    await set(g, ana.id, { photoKey: `${g.gymId}/members/${ana.id}/${uuidv7()}`, leaderboardPhoto: true });
    const html = await page(app, token);
    expect(html).toMatch(/data-avatar=""[^>]*>AS<img src="[^"]+" alt=""[^>]*data-avatar-photo=""/);
    expect((await app.request(avatars(html)['Ana S.']!)).status).toBe(404);
  });

  it('writes one line for many failed photos of a gym in a window, and the next in the window after', async () => {
    const g = await gym(), other = await gym(), at = new TestClock(now);
    /** Three members with photos, and a request for each of the gym's photos. */
    const screen = async (each: Gym) => {
      const token = await linkOf(each), app = server(each, { at });
      await board(each);
      for (const firstName of ['Ana', 'Ben', 'Cal']) await photo(each, (await member(each, { firstName, lastName: 'Silva' })).id);
      const srcs = Object.values(avatars(await page(app, token))).map((src) => src!);
      expect(srcs).toHaveLength(3);
      return async () => { for (const src of srcs) expect((await app.request(src)).status).toBe(404); };
    };
    const requestOwn = await screen(g), requestOther = await screen(other);
    const lines: string[] = [], previous = setLogSink((line) => { lines.push(line); });
    vi.spyOn(store(g.gymId), 'head').mockRejectedValue(new Error('storage unreachable'));
    vi.spyOn(store(other.gymId), 'head').mockRejectedValue(new Error('storage unreachable'));
    try {
      for (let read = 0; read < 4; read++) { await requestOwn(); at.advance(60_000); }
      expect(lines).toHaveLength(1);
      // Another gym's failures have their own line.
      await requestOther();
      expect(lines.map((line) => (JSON.parse(line) as { gymId: string }).gymId)).toEqual([g.gymId, other.gymId]);
      at.advance(leaderboardPhotoWarnEveryMs - 4 * 60_000);
      await requestOwn();
      expect(lines).toHaveLength(3);
    } finally {
      setLogSink(previous);
      vi.restoreAllMocks();
    }
  });

  it('remembers only so many gyms when it limits the warnings', () => {
    const due = createPhotoWarningLimit(2), at = new Date(now);
    expect([due('a', at), due('a', at), due('b', at)]).toEqual([true, false, true]);
    // A third gym takes the place of the one warned about longest ago, which then warns again.
    expect([due('c', at), due('b', at), due('a', at)]).toEqual([true, false, true]);
    expect(due('a', new Date(at.getTime() + leaderboardPhotoWarnEveryMs))).toBe(true);
  });

  it('answers not found when storage fails, with a log line that carries neither the link nor the stored key', async () => {
    const g = await gym(), token = await linkOf(g), at = new TestClock(now), app = server(g, { at });
    await board(g);
    const ana = await member(g, { firstName: 'Ana', lastName: 'Silva', checkins: 2 });
    const key = await photo(g, ana.id);
    const src = avatars(await page(app, token))['Ana S.']!;
    const outage = () => Promise.reject(new Error(`storage unreachable while reading ${key} for ${src}`));
    const lines: string[] = [], previous = setLogSink((line) => { lines.push(line); });
    try {
      for (const [failing, request] of [
        ['uploads', () => server(g, { at, uploadsFor: outage }).request(src)],
        ['head', () => { vi.spyOn(store(g.gymId), 'head').mockImplementationOnce(outage); return app.request(src); }],
        ['get', () => { vi.spyOn(store(g.gymId), 'get').mockImplementationOnce(outage); return app.request(src); }],
        // The object's first bytes arrive and the rest doesn't.
        ['body', () => {
          let reads = 0;
          vi.spyOn(store(g.gymId), 'get').mockImplementationOnce(async () => new ReadableStream<Uint8Array>({
            pull(controller) {
              if (reads++ === 0) controller.enqueue(new Uint8Array([1]));
              else controller.error(new Error(`connection reset while reading ${key} for ${src}`));
            },
          }));
          return app.request(src);
        }],
      ] as const) {
        lines.length = 0;
        at.advance(leaderboardPhotoWarnEveryMs);
        const response = await request();
        expect(response.status, failing).toBe(404);
        expect(await response.json(), failing).toMatchObject({ error: { code: 'not_found' } });
        expect(lines, failing).toHaveLength(1);
        expect(JSON.parse(lines[0]!), failing).toMatchObject({ level: 'warn', event: 'displays.leaderboard.photo_unreadable', gymId: g.gymId });
        for (const secret of [token, key, ana.id, src.split('/').pop()!, '/display/', '/members/'])
          expect(lines[0], failing + ': ' + secret).not.toContain(secret);
      }
    } finally {
      setLogSink(previous);
      vi.restoreAllMocks();
    }
    // Storage back: the same reference answers again.
    expect((await app.request(src)).status).toBe(200);
  });

  it('stops answering every reference once the display link is replaced', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await board(g);
    const ana = await member(g, { firstName: 'Ana', lastName: 'Silva', checkins: 2 });
    await photo(g, ana.id);
    const src = avatars(await page(app, token))['Ana S.']!;
    const replaced = await linkOf(g);
    expect(replaced).not.toBe(token);
    expect((await app.request(src)).status).toBe(404);
    expect((await app.request(displayPagePath(replaced, 'leaderboardPhoto', src.split('/').pop()!))).status).toBe(404);
    const fresh = avatars(await page(app, replaced))['Ana S.']!;
    expect(fresh.startsWith(displayPagePath(replaced, 'leaderboard') + '/photos/')).toBe(true);
    expect((await app.request(fresh)).status).toBe(200);
  });
});
