// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import { clock as defaultClock, type Clock } from '../../core/clock.js';
import { createContentPackService } from '../../areas/ranks/packs.js';
import { loadContentPacks } from '../../areas/ranks/packs.loader.js';
import { flavourOf } from './flavours/index.js';
import type { SeedStep } from './index.js';

/** Applies the flavour's content pack: its programs, rank systems and class tags. */
export function foundationSeed(options: { scope?: typeof forGym; clock?: Clock; packsDirectory?: string } = {}): SeedStep {
  return { id: 'foundation', kind: 'flavour', async run(context) {
    const id = flavourOf(context).pack, pack = (await loadContentPacks(options.packsDirectory)).find((item) => item.id === id);
    if (!pack) throw new Error(`Demo seed requires the "${id}" content pack`);
    await createContentPackService({ scope: options.scope ?? forGym, clock: options.clock ?? defaultClock })
      .apply({ gymId: context.gymId, actor: { kind: 'system' } }, pack);
  } };
}
