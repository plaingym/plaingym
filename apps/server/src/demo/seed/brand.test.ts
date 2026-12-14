// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { gymBrandingInputSchema } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { createSettingsService } from '../../areas/settings/settings.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createDesignService } from '../../modules/website/design.service.js';
import { brandSeed, demoHeadingFontFile, demoLooks } from './brand.js';
import { demoFlavours } from './flavours/index.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-14T12:00:00Z');
const context = (gymId: string) => ({ gymId, timezone: 'UTC', enabledModules: new Set<string>() });

it('has a look for every flavour, each one the settings would accept', () => {
  expect(Object.keys(demoLooks).sort()).toEqual([...demoFlavours.keys()].sort());
  for (const look of Object.values(demoLooks)) {
    expect(gymBrandingInputSchema.safeParse(look).success).toBe(true);
    // A visitor's own light or dark choice keeps working in the demo.
    expect(look).not.toHaveProperty('backgroundColor');
  }
});

it('gives a demo gym its flavour\'s look and a display background once, keeping later changes', async () => {
  const gymId = uuidv7(), other = uuidv7();
  await factory('gyms', gymId, { branding: { primaryColor: '#155e55' } }); await factory('gyms', other);
  const uploads = new FakeUploads(gymId, clock), options = { scope: db.forGym, clock, uploadsFor: async () => uploads };
  const settings = createSettingsService(options), step = brandSeed(options);
  const flavour = demoFlavours.get('karate')!;
  await step.run({ ...context(gymId), flavour });
  const seeded = await settings.get(gymId);
  // The flavour's heading font is the one uploaded to the sample design: the same letters, chosen as the gym's own.
  expect(seeded.branding).toMatchObject({ primaryColor: '#155e55', ...demoLooks.karate, headingFont: expect.stringMatching(/^upload:[0-9a-f]{32}$/) });
  const [font] = seeded.branding.uploadedFonts!;
  expect(font).toMatchObject({ name: demoHeadingFontFile, id: seeded.branding.headingFont!.slice('upload:'.length) });
  const bytes = await new Response((await uploads.get(font!.key))!).bytes();
  expect(Buffer.from(bytes.subarray(0, 4)).toString('latin1')).toBe('wOF2');
  expect(bytes.length).toBeGreaterThan(10_000);
  expect((await createDesignService(options).state(gymId)).draft!.assets.map((asset) => asset.name)).toEqual([demoHeadingFontFile]);
  expect(seeded.branding.displayBackgroundKey).toMatch(new RegExp(`^${gymId}/brand/display/`));
  expect((await uploads.list()).map((file) => [file.key.slice(0, file.key.lastIndexOf('/')), file.contentType]).sort()).toEqual([
    [`${gymId}/brand/display`, 'image/jpeg'], [`${gymId}/brand/fonts`, 'font/woff2'], [`${gymId}/website/design`, 'font/woff2']]);
  await settings.update({ gymId, actor: { kind: 'system' } }, 'general', { revision: seeded.revision, branding: { primaryColor: '#155e55' } });
  await step.run({ ...context(gymId), flavour });
  expect((await settings.get(gymId)).branding).toEqual({ primaryColor: '#155e55', displayBackgroundKey: seeded.branding.displayBackgroundKey });
  expect((await settings.get(other)).branding).toEqual({});
});
