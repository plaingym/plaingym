// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { TestClock } from '../../core/clock.js';
import { createDesignService } from '../../modules/website/design.service.js';
import { createWebsiteService } from '../../modules/website/service.js';
import { previewLinks, renderSitePage } from '../../modules/website/site.page.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { demoUploads } from '../uploads.js';
import { sampleDesignCss, samplePage, websiteDesignSeed } from './website-design.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-14T12:00:00Z');
const context = (gymId: string) => ({ gymId, timezone: 'UTC', enabledModules: new Set<string>() });

it('seeds one draft design with its photo once, publishes nothing, leaves other gyms alone and keeps visitor uploads refused', async () => {
  const gymId = uuidv7(), other = uuidv7();
  await factory('gyms', gymId); await factory('gyms', other);
  const uploads = new FakeUploads(gymId, clock), otherUploads = new FakeUploads(other, clock);
  const options = { scope: db.forGym, clock, uploadsFor: async (id: string) => id === gymId ? uploads : otherUploads };
  const service = createDesignService(options), step = websiteDesignSeed(options);
  await step.run(context(gymId));
  const seeded = await service.state(gymId);
  expect(seeded.published).toBeNull();
  expect(seeded.previous).toBeNull();
  expect(seeded.draft).toMatchObject({ status: 'draft', mode: 'extend', assets: [{ name: 'mats.jpg', contentType: 'image/jpeg' }] });
  expect(seeded.draft!.cssBytes).toBeGreaterThan(0);
  const { css } = await service.stylesheet(gymId, 'preview');
  expect(css).toContain(`url(assets/${seeded.draft!.assets[0]!.file})`);
  expect(seeded.draft!.pages).toEqual([{ place: 0, slug: 'first-class', title: 'Your first class', bytes: new TextEncoder().encode(samplePage.html).length }]);
  const files = await uploads.list();
  expect(files).toHaveLength(2);
  for (const file of files) expect(file.key).toMatch(new RegExp(`^${gymId}/website/design/`));

  await step.run(context(gymId));
  expect(await service.state(gymId)).toEqual(seeded);
  expect(await uploads.list()).toEqual(files);
  expect(await service.state(other)).toEqual({ draft: null, published: null, previous: null });
  expect(await otherUploads.list()).toEqual([]);
  await expect(demoUploads(uploads).put(`${gymId}/website/design/visitor.css`, new Uint8Array([1]), 'text/css'))
    .rejects.toMatchObject({ code: 'forbidden' });
});

it('renders the sample page with the gym\'s own classes and plans in the preview', async () => {
  const gymId = uuidv7(), uploads = new FakeUploads(gymId, clock);
  await factory('gyms', gymId, { name: 'Demo Gym' });
  await factory('classTemplates', gymId, { name: 'Morning fundamentals' });
  await factory('plans', gymId, { name: 'Unlimited monthly' });
  const options = { scope: db.forGym, clock, uploadsFor: async () => uploads };
  await websiteDesignSeed(options).run(context(gymId));
  const site = await createWebsiteService(options).site(gymId, [], { preview: true, slug: 'first-class' });
  const html = renderSitePage({ site, page: { slug: 'first-class' }, t: createTranslator(locales.en ?? {}), origin: 'https://demo.example.test', nonce: 'test',
    links: previewLinks });
  for (const text of ['<h2>New to Demo Gym?</h2>', 'href="/trial"', 'Morning fundamentals', 'Unlimited monthly',
    `/api/website/design/preview/${site.design!.version}/assets/`]) expect(html).toContain(text);
  expect(html).not.toContain('{{');
});

it('finishes a draft a retry finds half made, and leaves a published design alone', async () => {
  const gymId = uuidv7(), published = uuidv7(), uploads = new FakeUploads(gymId, clock), publishedUploads = new FakeUploads(published, clock);
  await factory('gyms', gymId); await factory('gyms', published);
  const options = { scope: db.forGym, clock, uploadsFor: async (id: string) => id === gymId ? uploads : publishedUploads };
  const service = createDesignService(options), step = websiteDesignSeed(options), actor = (id: string) => ({ gymId: id, actor: { kind: 'system' as const } });
  // Stopped after the stylesheet, before the page.
  let state = await service.uploadAsset(actor(gymId), { revision: null, name: 'mats.jpg', base64: Buffer.from([255, 216, 255, 224, 0, 16]).toString('base64') });
  await service.save(actor(gymId), { revision: state.draft!.revision, mode: 'extend', css: sampleDesignCss });
  await step.run(context(gymId));
  expect((await service.state(gymId)).draft!.pages.map((page) => page.slug)).toEqual(['first-class']);

  state = await service.save(actor(published), { revision: null, mode: 'extend', css: 'h1 { color: #000000; }' });
  state = await service.publish(actor(published), { revision: state.draft!.revision });
  await step.run(context(published));
  expect(await service.state(published)).toEqual(state);
});
