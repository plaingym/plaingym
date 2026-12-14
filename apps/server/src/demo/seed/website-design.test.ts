// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createDesignService } from '../../modules/website/design.service.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { demoUploads } from '../uploads.js';
import { websiteDesignSeed } from './website-design.js';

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
  const { css } = await service.stylesheet(gymId, 'draft');
  expect(css).toContain(`url(assets/${seeded.draft!.assets[0]!.file})`);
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
