// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { uuidv7, type Transaction } from '@plaingym/db';
import { TestClock } from '../../core/clock.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { GymCache } from './design.cache.js';
import { createDesignService, readSiteDesign, type DesignOptions } from './design.service.js';
import { compilePart } from './partials.js';

vi.mock('./partials.js', async (original) => {
  const actual = await original<typeof import('./partials.js')>();
  return { ...actual, compilePart: vi.fn(actual.compilePart) };
});

describe('a cache shared by gyms', () => {
  it('drops a gym\'s own least recently used entry past its share, and no other gym\'s', () => {
    const cache = new GymCache<number>(3, 10);
    cache.set('south', 'a', 1);
    for (let n = 0; n < 3; n++) cache.set('north', String(n), n);
    cache.get('north', '0');
    for (let n = 3; n < 5; n++) cache.set('north', String(n), n);
    expect(['0', '1', '2', '3', '4'].map((key) => cache.get('north', key)?.value)).toEqual([0, undefined, undefined, 3, 4]);
    for (let n = 5; n < 100; n++) cache.set('north', String(n), n);
    expect(cache.get('south', 'a')).toEqual({ value: 1 });
  });

  it('drops from the gym that used it longest ago once it is full', () => {
    const cache = new GymCache<string>(2, 4);
    for (const gym of ['a', 'b']) for (const key of ['1', '2']) cache.set(gym, key, gym + key);
    cache.get('a', '1');
    cache.set('c', '1', 'c1');
    expect([cache.get('b', '1'), cache.get('b', '2')?.value]).toEqual([undefined, 'b2']);
    cache.set('c', '2', 'c2');
    expect([cache.get('a', '1'), cache.get('a', '2')].filter(Boolean)).toHaveLength(1);
    expect([cache.get('b', '2')?.value, cache.get('c', '1')?.value, cache.get('c', '2')?.value]).toEqual(['b2', 'c1', 'c2']);
  });

  it('keeps a null, and replaces an entry without counting it twice', () => {
    const cache = new GymCache<string | null>(2, 2);
    cache.set('a', '1', null); cache.set('b', '1', 'old');
    for (let n = 0; n < 5; n++) cache.set('b', '1', 'new');
    expect(cache.get('a', '1')).toEqual({ value: null });
    expect(cache.get('b', '1')).toEqual({ value: 'new' });
    expect(cache.get('a', 'b')).toBeUndefined();
  });
});

describe('a gym\'s design caches', () => {
  const clock = new TestClock('2026-12-14T12:00:00Z');
  /** The design row a gym's reads find; the caches sit above the database, so these tests need none. */
  const rows = new Map<string, Record<string, unknown>>();
  const reading = (gymId: string) => ({ select: () => ({ from: () => ({ where: async () => [rows.get(gymId)] }) }) }) as unknown as Transaction;
  const scope = ((gymId: string, fn: (tx: Transaction) => Promise<unknown>) => fn(reading(gymId))) as NonNullable<DesignOptions['scope']>;
  const publish = (gymId: string, values: Record<string, unknown>) => rows.set(gymId, { id: uuidv7(), gymId, status: 'published', mode: 'extend', revision: 1,
    cssKey: null, cssHash: null, cssBytes: null, assets: [], parts: {}, publishedAt: null, ...values });
  const compile = vi.mocked(compilePart);
  beforeEach(() => { rows.clear(); });

  it('keeps a gym\'s checked pages while another gym goes through many more than its share', async () => {
    const north = uuidv7(), south = uuidv7();
    const view = async (gymId: string, pages: readonly string[]) => {
      publish(gymId, { parts: { pages: pages.map((html, at) => ({ slug: 'page-' + at, title: 'Page', html })) } });
      const before = compile.mock.calls.length;
      expect((await readSiteDesign(reading(gymId), gymId))!.pages).toHaveLength(pages.length);
      return compile.mock.calls.length - before;
    };
    const pages = (from: number) => Array.from({ length: 10 }, (_, at) => `<p>Page ${from + at}</p>`);
    expect(await view(south, pages(0))).toBe(10);
    for (let round = 1; round <= 30; round++) expect(await view(north, pages(round * 10))).toBe(10);
    expect(await view(south, pages(0))).toBe(0);
    // The gym's own full design stays too.
    expect(await view(north, pages(300))).toBe(0);
  });

  it('keeps a gym\'s served stylesheet while another gym goes through many more than its share', async () => {
    const north = uuidv7(), south = uuidv7(), uploads = new Map([north, south].map((id) => [id, new FakeUploads(id, clock)]));
    const service = createDesignService({ scope, clock, uploadsFor: async (id) => uploads.get(id)! });
    const read = vi.fn<(gymId: string) => void>();
    for (const [id, files] of uploads) { const get = files.get.bind(files); files.get = (...args) => { read(id); return get(...args); }; }
    const serve = async (gymId: string, n: number) => {
      const key = `${gymId}/website/design/${uuidv7()}.css`;
      await uploads.get(gymId)!.put(key, new TextEncoder().encode(`p{order:${n}}`), 'text/css');
      publish(gymId, { cssKey: key, cssHash: String(n), cssBytes: 10 });
      expect((await service.stylesheet(gymId, 'published')).css).toContain(`order:${n}`);
    };
    await serve(south, 1);
    for (let n = 0; n < 100; n++) await serve(north, n);
    read.mockClear();
    expect((await service.stylesheet(south, 'published')).css).toContain('order:1');
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['with a line', 'p{color:red}\n@import "x.css";', { css: ['import'], line: ['2'] }],
    ['with a detail', 'a::after{content:"@import"}', { css: ['import'], detail: ['@import'] }],
  ])('answers a refused stylesheet the same way again %s, without reading it again', async (_name, source, details) => {
    const gymId = uuidv7(), files = new FakeUploads(gymId, clock), key = `${gymId}/website/design/${uuidv7()}.css`;
    const service = createDesignService({ scope, clock, uploadsFor: async () => files });
    await files.put(key, new TextEncoder().encode(source), 'text/css');
    publish(gymId, { cssKey: key, cssHash: 'refused', cssBytes: source.length });
    const get = vi.spyOn(files, 'get');
    const answer = () => service.stylesheet(gymId, 'published').then(() => undefined, (error: unknown) => error);
    const first = await answer(), second = await answer();
    for (const error of [first, second])
      expect(error).toMatchObject({ code: 'invalid_request', message: 'The stylesheet was refused.', details });
    expect((second as { details: unknown }).details).toStrictEqual((first as { details: unknown }).details);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('reads a stylesheet again after its file couldn\'t be read', async () => {
    const gymId = uuidv7(), files = new FakeUploads(gymId, clock), key = `${gymId}/website/design/${uuidv7()}.css`;
    const service = createDesignService({ scope, clock, uploadsFor: async () => files });
    publish(gymId, { cssKey: key, cssHash: 'late', cssBytes: 12 });
    await expect(service.stylesheet(gymId, 'published')).rejects.toMatchObject({ code: 'not_found' });
    await files.put(key, new TextEncoder().encode('p{color:red}'), 'text/css');
    expect((await service.stylesheet(gymId, 'published')).css).toContain('p{color:red}');
  });
});
