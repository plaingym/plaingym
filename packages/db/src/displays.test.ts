// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from './id.js';
import { displayDocuments, displaySettings, roundTimers } from './schema/displays.js';
import { assertCatalog } from './security/catalog.js';
import { useTestDatabase } from './testing/database.js';
import { createFactories } from './testing/factories.js';

const database = useTestDatabase(), factory = createFactories(database);
const gymA = uuidv7(), gymB = uuidv7();
const token = 'T'.repeat(43);
const check = { cause: { code: '23514' } };
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); });

describe('gym display storage boundaries', () => {
  it('passes the live forced-RLS and composite-reference catalog check', async () => {
    expect(await assertCatalog(database.app.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  });
  it.each([['displaySettings', displaySettings], ['displayDocuments', displayDocuments], ['roundTimers', roundTimers]] as const)(
    'isolates reads and writes for %s', async (name, table) => {
      const gym = uuidv7(); await factory('gyms', gym);
      const row = await factory(name, gym), byId = eq(table.id, row.id);
      expect(await database.forGym(gym, tx => tx.select().from(table).where(byId))).toHaveLength(1);
      expect(await database.forGym(gymA, tx => tx.select().from(table).where(byId))).toEqual([]);
      expect(await database.app.db.select().from(table).where(byId)).toEqual([]);
      expect(await database.forSystem(tx => tx.select().from(table).where(byId))).toEqual([]);
      expect(await database.forGym(gymA, tx => tx.update(table).set({ createdAt: new Date(0) }).where(byId).returning())).toEqual([]);
      expect(await database.forGym(gymA, tx => tx.delete(table).where(byId).returning())).toEqual([]);
      await expect(database.forGym(gymA, tx => tx.insert(table).values({ ...row, id: uuidv7() })))
        .rejects.toMatchObject({ cause: { code: '42501' } });
    });
});

describe('display settings', () => {
  it('start off with one row per gym and a link only with its creation time', async () => {
    expect(await factory('displaySettings', gymA)).toMatchObject({ linkToken: null, linkCreatedAt: null, leaderboardEnabled: false,
      leaderboardIncludeMinors: false, revision: 1 });
    await expect(factory('displaySettings', gymA)).rejects.toMatchObject({ cause: { code: '23505' } });
    await expect(factory('displaySettings', gymB, { linkToken: token })).rejects.toMatchObject(check);
    await expect(factory('displaySettings', gymB, { linkCreatedAt: new Date() })).rejects.toMatchObject(check);
    await expect(factory('displaySettings', gymB, { linkToken: 'short', linkCreatedAt: new Date() })).rejects.toMatchObject(check);
    await expect(factory('displaySettings', gymB, { linkToken: 'T'.repeat(42) + '=', linkCreatedAt: new Date() })).rejects.toMatchObject(check);
    expect(await factory('displaySettings', gymB, { linkToken: token, linkCreatedAt: new Date() })).toMatchObject({ linkToken: token });
  });
});

describe('display documents', () => {
  const pdf = (gym: string) => ({ kind: 'pdf', body: '', fileKey: gym + '/displays/documents/rules.pdf', contentType: 'application/pdf', bytes: 1000, pages: 2 });
  const image = (gym: string) => ({ kind: 'image', body: '', fileKey: gym + '/displays/documents/poster', contentType: 'image/png', bytes: 1000 });
  it('accept text, a bounded PDF in the gym\'s own folder and a PNG or JPEG image', async () => {
    await factory('displayDocuments', gymA);
    await factory('displayDocuments', gymA, pdf(gymA));
    await factory('displayDocuments', gymA, image(gymA));
    await factory('displayDocuments', gymA, { ...image(gymA), contentType: 'image/jpeg' });
  });
  it.each([
    ['an empty text', { body: '   ' }], ['a text over 10,000 characters', { body: 'x'.repeat(10_001) }],
    ['a text with a file', { fileKey: 'x' }], ['an empty title', { title: '' }], ['a long title', { title: 'x'.repeat(201) }],
    ['an unknown kind', { kind: 'video' }], ['a negative position', { position: -1 }],
  ])('refuse %s', async (_name, values) => {
    await expect(factory('displayDocuments', gymA, values)).rejects.toMatchObject(check);
  });
  it.each([
    ['another gym\'s folder', { fileKey: uuidv7() + '/displays/documents/rules.pdf' }], ['another content type', { contentType: 'image/png' }],
    ['no pages', { pages: null }], ['over 20 pages', { pages: 21 }], ['over 10 MiB', { bytes: 10 * 1024 * 1024 + 1 }], ['a body', { body: 'x' }],
  ])('refuse a PDF in %s', async (_name, values) => {
    await expect(factory('displayDocuments', gymA, { ...pdf(gymA), ...values })).rejects.toMatchObject(check);
  });
  it.each([
    ['a GIF', { contentType: 'image/gif' }], ['pages', { pages: 1 }], ['another gym\'s folder', { fileKey: uuidv7() + '/displays/documents/poster' }],
  ])('refuse an image with %s', async (_name, values) => {
    await expect(factory('displayDocuments', gymA, { ...image(gymA), ...values })).rejects.toMatchObject(check);
  });
});

describe('round timers', () => {
  it('start idle at run revision one', async () => {
    expect(await factory('roundTimers', gymA)).toMatchObject({ runStatus: 'idle', runStartedAt: null, runElapsedMs: 0, runRevision: 1,
      prepSeconds: 0, warningSeconds: 0, revision: 1 });
  });
  it('accept the bounds', async () => {
    await factory('roundTimers', gymA, { rounds: 1, roundSeconds: 10, restSeconds: 0, prepSeconds: 0, warningSeconds: 0 });
    await factory('roundTimers', gymA, { rounds: 50, roundSeconds: 3600, restSeconds: 600, prepSeconds: 60, warningSeconds: 60 });
    await factory('roundTimers', gymA, { roundSeconds: 11, warningSeconds: 10 });
  });
  it.each([
    ['no rounds', { rounds: 0 }], ['51 rounds', { rounds: 51 }], ['a 9 s round', { roundSeconds: 9 }], ['a round over an hour', { roundSeconds: 3601 }],
    ['a negative rest', { restSeconds: -1 }], ['a rest over 10 minutes', { restSeconds: 601 }], ['a get-ready over a minute', { prepSeconds: 61 }],
    ['a warning over a minute', { warningSeconds: 61 }], ['a warning as long as the round', { roundSeconds: 30, warningSeconds: 30 }],
    ['an empty name', { name: '' }], ['a long name', { name: 'x'.repeat(101) }], ['a malformed key', { publicKey: 'short' }],
  ])('refuse %s', async (_name, values) => {
    await expect(factory('roundTimers', gymA, values)).rejects.toMatchObject(check);
  });
  it('keep each run state consistent', async () => {
    await factory('roundTimers', gymA, { runStatus: 'running', runStartedAt: new Date(), runElapsedMs: 5000 });
    await factory('roundTimers', gymA, { runStatus: 'paused', runElapsedMs: 5000 });
    for (const values of [{ runStatus: 'idle', runElapsedMs: 1 }, { runStatus: 'idle', runStartedAt: new Date() },
      { runStatus: 'running' }, { runStatus: 'paused', runStartedAt: new Date() }, { runStatus: 'stopped' }, { runElapsedMs: -1 }]) {
      await expect(factory('roundTimers', gymA, values)).rejects.toMatchObject(check);
    }
  });
  it('keep public keys unique per gym', async () => {
    const row = await factory('roundTimers', gymA);
    await expect(factory('roundTimers', gymA, { publicKey: row.publicKey })).rejects.toMatchObject({ cause: { code: '23505' } });
    await factory('roundTimers', gymB, { publicKey: row.publicKey });
  });
});
