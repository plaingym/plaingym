// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The brand's uploaded fonts. A gym's heading or body font may be a WOFF2 file it uploaded elsewhere (the website
 * module's design), so whoever holds those uploads registers here how to find one. The brand keeps its own copy of the
 * file, so changing or discarding the upload leaves the chosen font as it is.
 */
import { uuidv7 } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import type { Uploads } from '../../infra/storage/index.js';
import { releaseFiles } from '../../infra/storage/release.js';

/** The folder of the brand's font copies; only a key under it is ever served or released. */
export const brandFontPrefix = (gymId: string) => `${gymId}/brand/fonts/`;

export interface BrandFonts {
  /** Copies the gym's uploaded font `id` into the brand's folder; null when the gym has no such upload. */
  copy(gymId: string, id: string): Promise<{ key: string; name: string } | null>;
  /** Marks copies the brand no longer names deleted, once the save that released them committed. */
  release(gymId: string, keys: readonly string[]): Promise<void>;
}

export function createBrandFonts(options: {
  clock?: Clock;
  uploadsFor?: (gymId: string) => Promise<Uploads>;
  /** The gym's uploaded WOFF2 file with this ID, if it has one. */
  find: (gymId: string, id: string) => Promise<{ name: string; bytes: Uint8Array } | null>;
}): BrandFonts {
  const clock = options.clock ?? defaultClock;
  const uploads = async (gymId: string) => {
    if (!options.uploadsFor) throw new AppError('unavailable', 'Uploads are not configured');
    return options.uploadsFor(gymId);
  };
  return {
    async copy(gymId, id) {
      const font = await options.find(gymId, id);
      if (!font) return null;
      const key = brandFontPrefix(gymId) + uuidv7(clock.now().getTime());
      await (await uploads(gymId)).put(key, font.bytes, 'font/woff2');
      return { key, name: font.name };
    },
    async release(gymId, keys) {
      const own = keys.filter((key) => key.startsWith(brandFontPrefix(gymId)));
      if (own.length) await releaseFiles(gymId, own, uploads, 'brand.release_failed');
    },
  };
}

let registered: BrandFonts | undefined;
/** Called by the module that holds the uploads, at startup; without it no uploaded font can be newly chosen. */
export function registerBrandFonts(fonts: BrandFonts) { registered = fonts; }
export const registeredBrandFonts = () => registered;
