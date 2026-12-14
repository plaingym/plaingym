// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { auditEvents, forGym, writeAudit } from '@plaingym/db';
import { hasBrandTokens } from '@plaingym/shared/brand';
import type { GymBranding } from '@plaingym/shared/contracts';
import { demoWebsitePhotoUrl } from '../../assets.js';
import { clock as defaultClock } from '../../core/clock.js';
import { createSettingsService } from '../../areas/settings/settings.js';
import { createDisplayBackgrounds } from '../../public/pages/brand-images.js';
import type { WebsiteOptions } from '../../modules/website/service.js';
import { flavourOf } from './flavours/index.js';
import type { SeedStep } from './index.js';

export const brandSeeded = 'demo.brand_seeded';

type Look = Pick<GymBranding, 'accentColor' | 'headingFont' | 'bodyFont' | 'cornerRadius'>;
/**
 * A look for each kind of gym. None sets a background or card color, so a visitor's own light or dark choice still
 * applies to the portal and the public pages.
 */
export const demoLooks: Readonly<Record<string, Look>> = {
  bjj: { accentColor: '#9a3412', headingFont: 'oswald', bodyFont: 'inter', cornerRadius: 'small' },
  judo: { accentColor: '#1d4ed8', headingFont: 'lora', bodyFont: 'inter', cornerRadius: 'small' },
  karate: { accentColor: '#b91c1c', headingFont: 'lora', bodyFont: 'atkinson', cornerRadius: 'square' },
  'muay-thai': { accentColor: '#a21caf', headingFont: 'oswald', bodyFont: 'inter', cornerRadius: 'square' },
  'functional-fitness': { accentColor: '#15803d', headingFont: 'oswald', bodyFont: 'atkinson', cornerRadius: 'large' },
};

/**
 * The flavour's brand: accent color, fonts, corners and a display background, which the public pages, the portal,
 * the kiosk and the displays show. Once; an owner's later changes are kept on a retry.
 */
export function brandSeed(options: WebsiteOptions): SeedStep {
  return { id: 'brand', kind: 'flavour', async run(context) {
    const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
    const [seeded] = await scope(context.gymId, (tx) => tx.select({ id: auditEvents.id }).from(auditEvents)
      .where(eq(auditEvents.action, brandSeeded)).limit(1));
    if (seeded) return;
    const actor = { gymId: context.gymId, actor: { kind: 'system' as const } };
    const settings = createSettingsService({ scope, clock });
    let gym = await settings.get(context.gymId);
    if (!hasBrandTokens(gym.branding))
      gym = await settings.update(actor, 'general', { revision: gym.revision,
        branding: { ...gym.branding, ...demoLooks[flavourOf(context).id] ?? demoLooks.bjj } });
    if (!gym.branding.displayBackgroundKey)
      // The sample website photo, washed out behind the screens' text.
      await createDisplayBackgrounds({ scope, clock, ...(options.uploadsFor ? { uploadsFor: options.uploadsFor } : {}) })
        .upload(actor, { revision: gym.revision, contentType: 'image/jpeg', base64: (await readFile(demoWebsitePhotoUrl)).toString('base64') });
    await scope(context.gymId, (tx) => writeAudit(tx, { gymId: context.gymId, actorKind: 'system', action: brandSeeded,
      targetType: 'gym', targetId: context.gymId, after: { seeded: true }, occurredAt: clock.now() }));
  } };
}
