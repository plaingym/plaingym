// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { auditEvents, forGym, writeAudit } from '@plaingym/db';
import { updateLanguageSettingsRequestSchema } from '@plaingym/shared/contracts';
import { demoWebsiteLogoUrl, demoWebsitePhotoUrl } from '../../assets.js';
import { clock as defaultClock } from '../../core/clock.js';
import { createSettingsService } from '../../areas/settings/settings.js';
import { createWebsiteService, type WebsiteOptions } from '../../modules/website/service.js';
import { flavourOf } from './flavours/index.js';
import type { SeedStep } from './index.js';

export const websitePublished = 'demo.website_published';

/**
 * The flavour's website text and contact details. Uses only the trusted seed upload resolver, never the visitor upload allowance. Once, it also fills in the site's empty
 * text and the gym's empty address (with that address's country, for a gym that has none) and turns the website on,
 * so the demo shows the public site; an owner's later changes, including turning it off, are kept on a retry.
 */
export function websiteSeed(options: WebsiteOptions): SeedStep {
  return { id: 'website', kind: 'flavour', async run(context) {
    const service = createWebsiteService(options), scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
    const demoWebsite = flavourOf(context).website;
    const actor = { gymId: context.gymId, actor: { kind: 'system' as const } };
    let current = await service.settings(context.gymId);
    // Preserve an owner's edits, and resume after either upload if seeding was interrupted.
    if (!current.photos.length) {
      const bytes = await readFile(demoWebsitePhotoUrl);
      current = await service.uploadPhoto(actor, { revision: current.revision, contentType: 'image/jpeg',
        base64: bytes.toString('base64'), alt: demoWebsite.photoAlt });
    }
    if (!current.logo) {
      const bytes = await readFile(demoWebsiteLogoUrl);
      current = await service.uploadLogo(actor, { revision: current.revision, contentType: 'image/png', base64: bytes.toString('base64') });
    }
    const [published] = await scope(context.gymId, tx => tx.select({ id: auditEvents.id }).from(auditEvents)
      .where(eq(auditEvents.action, websitePublished)).limit(1));
    if (published) return;
    if (current.tagline === null && current.about === null)
      await service.update(actor, { revision: current.revision, tagline: demoWebsite.tagline, about: demoWebsite.about,
        phone: current.phone ?? demoWebsite.phone, email: current.email ?? demoWebsite.email, primaryColor: current.primaryColor, photos: current.photos });
    const settings = createSettingsService({ scope, clock }), gym = await settings.get(context.gymId);
    const noAddress = !Object.values(gym.address).some(Boolean);
    let { revision } = gym;
    // The sample address brings its country. It is saved first, so a retry between the two saves still finds the address
    // empty. A gym with its own address or country keeps what it has, and so does one whose stored language no shipped
    // pack lists: the save takes only a listed one, and the language isn't the seed's to change.
    const language = updateLanguageSettingsRequestSchema.shape.language.safeParse(gym.language);
    if (noAddress && !gym.region && language.success)
      ({ revision } = await settings.update(actor, 'language', { revision, region: demoWebsite.address.country,
        language: language.data, currency: gym.currency, languageSwitcher: gym.languageSwitcher! }));
    if (!gym.websiteEnabled || noAddress)
      await settings.update(actor, 'general', { revision, websiteEnabled: true, ...(noAddress ? { address: demoWebsite.address } : {}) });
    await scope(context.gymId, tx => writeAudit(tx, { gymId: context.gymId, actorKind: 'system', action: websitePublished,
      targetType: 'gym', targetId: context.gymId, after: { websiteEnabled: true }, occurredAt: clock.now() }));
  } };
}
