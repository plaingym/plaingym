// SPDX-License-Identifier: AGPL-3.0-only
/** The files a gym's brand needs served: the bundled fonts and the gym's display background image. */
import { readFile } from 'node:fs/promises';
import { forGym, uuidv7, RevisionConflictError } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { maxDisplayBackgroundBytes, removeDisplayBackgroundRequestSchema, uploadDisplayBackgroundRequestSchema } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { logError } from '../../core/log.js';
import { createSettingsService } from '../../areas/settings/settings.js';
import { releaseFiles } from '../../infra/storage/release.js';
import type { Uploads } from '../../infra/storage/index.js';
import { brandFontFiles } from './theme.js';

/** Where the build puts each font, by the only file names the app serves. */
const fontPaths = new Map(brandFontFiles.map((file) => [file, `./public/brand-fonts/${file}`]));
const fonts = new Map<string, Promise<Uint8Array>>();
export async function readBrandFont(file: string): Promise<Uint8Array> {
  const path = fontPaths.get(file);
  if (!path) throw new AppError('not_found', 'Font not found');
  let cached = fonts.get(path);
  if (!cached) {
    // A missing deployment asset is logged once, never per request.
    cached = readFile(path).catch((error: unknown) => {
      logError('public.asset_unavailable', { asset: file }, error);
      throw new AppError('unavailable', 'Public page assets are unavailable; build the assets and restart the server');
    });
    fonts.set(path, cached);
  }
  return cached;
}

const signatures: Readonly<Record<string, (bytes: Buffer) => boolean>> = {
  'image/png': (bytes) => bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  'image/jpeg': (bytes) => bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  'image/webp': (bytes) => bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP',
};
/** The folder the gym's display backgrounds are uploaded to; only a key under it is ever served or released. */
export const displayBackgroundPrefix = (gymId: string) => `${gymId}/brand/display/`;

export function createDisplayBackgrounds(options: { scope?: typeof forGym; clock?: Clock; uploadsFor?: (gymId: string) => Promise<Uploads> } = {}) {
  const clock = options.clock ?? defaultClock;
  const settings = createSettingsService({ scope: options.scope ?? forGym, clock });
  const uploads = async (gymId: string) => {
    if (!options.uploadsFor) throw new AppError('unavailable', 'Uploads are not configured');
    return options.uploadsFor(gymId);
  };
  const release = async (gymId: string, key: string | null) => {
    if (key?.startsWith(displayBackgroundPrefix(gymId))) await releaseFiles(gymId, [key], uploads, 'brand.release_failed');
  };
  return {
    async upload(context: MutationContext, body: unknown) {
      const input = uploadDisplayBackgroundRequestSchema.parse(body);
      // A stale save is refused before its file is stored.
      if ((await settings.get(context.gymId)).revision !== input.revision) throw new RevisionConflictError();
      const bytes = Buffer.from(input.base64, 'base64');
      if (bytes.length > maxDisplayBackgroundBytes || !signatures[input.contentType]?.(bytes)) throw new AppError('invalid_request', 'Invalid image');
      const files = await uploads(context.gymId), key = displayBackgroundPrefix(context.gymId) + uuidv7(clock.now().getTime());
      await files.put(key, bytes, input.contentType);
      let saved;
      try { saved = await settings.setDisplayBackground(context, input.revision, key); }
      catch (error) { await release(context.gymId, key); throw error; }
      await release(context.gymId, saved.previous);
      return saved.settings;
    },
    async remove(context: MutationContext, body: unknown) {
      const input = removeDisplayBackgroundRequestSchema.parse(body);
      const saved = await settings.setDisplayBackground(context, input.revision, null);
      await release(context.gymId, saved.previous);
      return saved.settings;
    },
  };
}
