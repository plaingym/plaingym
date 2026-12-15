// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { uploadedFontChoice } from '@plaingym/shared/brand';
import { gymBrandingInputSchema } from '@plaingym/shared/contracts';
import { brandFontUrl } from '../../assets.js';
import { TestClock } from '../../core/clock.js';
import { createBrandFonts } from '../../areas/settings/brand-fonts.js';
import { createSettingsService } from '../../areas/settings/settings.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createDesignService } from '../../modules/website/design.service.js';
import { demoUploads } from '../uploads.js';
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

it('lets a demo sandbox switch away from its seeded heading font and back without writing a file', async () => {
  const gymId = uuidv7(), other = uuidv7();
  const demo = { demo: { sandbox: true, ready: true, expiresAt: '2026-12-15T12:00:00Z' } };
  await factory('gyms', gymId, { branding: { primaryColor: '#155e55' }, settings: demo });
  await factory('gyms', other, { settings: demo });
  const uploads = new FakeUploads(gymId, clock), otherUploads = new FakeUploads(other, clock);
  const flavour = demoFlavours.get('karate')!, otherFlavour = demoFlavours.get('bjj')!;
  await brandSeed({ scope: db.forGym, clock, uploadsFor: async () => uploads }).run({ ...context(gymId), flavour });
  await brandSeed({ scope: db.forGym, clock, uploadsFor: async () => otherUploads }).run({ ...context(other), flavour: otherFlavour });

  const sandboxUploads = async (id: string) => demoUploads(id === gymId ? uploads : otherUploads);
  const designs = createDesignService({ scope: db.forGym, clock, uploadsFor: sandboxUploads });
  const settings = createSettingsService({ scope: db.forGym, clock, fonts: createBrandFonts({ clock, uploadsFor: sandboxUploads, find: designs.font }) });
  const seeded = await settings.get(gymId), seededFont = seeded.branding.headingFont!, [kept] = seeded.branding.uploadedFonts!;

  const switched = await settings.update({ gymId, actor: { kind: 'system' } }, 'general', {
    revision: seeded.revision, branding: { ...seeded.branding, headingFont: 'lora' } });
  expect(switched.branding.headingFont).toBe('lora');
  expect(switched.branding.uploadedFonts).toEqual([kept]);
  expect((await uploads.head(kept!.key))?.deletedAt).toBeUndefined();

  const restored = await settings.update({ gymId, actor: { kind: 'system' } }, 'general', {
    revision: switched.revision, branding: { ...switched.branding, headingFont: seededFont } });
  expect(restored.branding.headingFont).toBe(seededFont);
  expect(restored.branding.uploadedFonts).toEqual([kept]);

  // A demo visitor still cannot choose another gym's font, or one of this gym's uploads that has no copy yet.
  const theirs = (await settings.get(other)).branding.headingFont!;
  await expect(settings.update({ gymId, actor: { kind: 'system' } }, 'general', {
    revision: restored.revision, branding: { ...restored.branding, headingFont: theirs } }))
    .rejects.toMatchObject({ code: 'invalid_request', details: { 'branding.headingFont': ['unknown_font'] } });

  const seedDesigns = createDesignService({ scope: db.forGym, clock, uploadsFor: async () => uploads });
  const { draft } = await seedDesigns.state(gymId);
  const added = await seedDesigns.uploadAsset({ gymId, actor: { kind: 'system' } }, { revision: draft!.revision,
    name: 'other.woff2', base64: (await readFile(brandFontUrl('inter'))).toString('base64') });
  const file = added.draft!.assets.find((asset) => asset.name === 'other.woff2')!.file;
  await expect(settings.update({ gymId, actor: { kind: 'system' } }, 'general', {
    revision: restored.revision, branding: { ...restored.branding, headingFont: uploadedFontChoice(file.slice(0, file.indexOf('.'))) } }))
    .rejects.toMatchObject({ code: 'forbidden' });
  expect((await uploads.list(`${gymId}/brand/fonts/`)).map((item) => item.key)).toEqual([kept!.key]);
});
