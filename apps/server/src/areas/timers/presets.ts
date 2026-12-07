// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, installedPacks } from '@plaingym/db';
import type { ContentPack } from '@plaingym/shared';
import type { TimerPresetGroup } from '@plaingym/shared/contracts';
import { currentLanguage } from '../../core/context-locale.js';
import { loadContentPacks, packText } from '../ranks/packs.loader.js';

/**
 * The ready-made timers of every content pack in the catalog that has any, grouped by pack: the packs this gym has
 * applied first, then the others, each by pack name, named and sorted in the request's language. Presets come from the
 * pack files; none are stored for a gym.
 */
export function createTimerPresetService(options: { scope?: typeof forGym; load?: () => Promise<readonly ContentPack[]> } = {}) {
  const scope = options.scope ?? forGym, load = options.load ?? loadContentPacks;
  return {
    async list(gymId: string): Promise<TimerPresetGroup[]> {
      const language = currentLanguage(), packs = await load();
      const installed = await scope(gymId, (tx) => tx.select({ packId: installedPacks.packId }).from(installedPacks)
        .where(eq(installedPacks.gymId, gymId)));
      const applied = new Set(installed.map((row) => row.packId));
      return packs.flatMap((pack) => pack.timerPresets?.length
        ? [{ packId: pack.id, packName: packText(pack, language).name, applied: applied.has(pack.id), presets: pack.timerPresets }] : [])
        .sort((a, b) => Number(b.applied) - Number(a.applied) || a.packName.localeCompare(b.packName, language));
    },
  };
}
export type TimerPresetService = ReturnType<typeof createTimerPresetService>;
