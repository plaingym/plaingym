// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { auditEvents, forGym, writeAudit } from '@plaingym/db';
import { demoWebsiteLogoUrl, demoWebsitePhotoUrl } from '../../assets.js';
import { clock as defaultClock } from '../../core/clock.js';
import { createSettingsService } from '../../areas/settings/settings.js';
import { createWebsiteService, type WebsiteOptions } from '../../modules/website/service.js';
import type { SeedStep } from './index.js';

export const websitePublished = 'demo.website_published';
/** Fictional text and contact details; the address and phone are sample values, the email uses the reserved `.invalid` domain. */
export const demoWebsite = {
  tagline: 'Friendly jiu-jitsu for adults and kids, beginners always welcome.',
  about: 'This is a sample gym for trying PlainGym. Classes run every weekday morning, lunchtime and evening, '
    + 'with kids classes after school and on Saturday mornings. Your first class is free: book a trial and borrow a gi.',
  phone: '555-0100', email: 'hello@example.invalid',
  address: { line1: '120 Sample Street', city: 'Riverside', region: 'CA', postalCode: '90000', country: 'US' },
} as const;

/**
 * Uses only the trusted seed upload resolver, never the visitor upload allowance. Once, it also fills in the site's empty
 * text and the gym's empty address and turns the website on, so the demo shows the public site; an owner's later
 * changes, including turning it off, are kept on a retry.
 */
export function websiteSeed(options: WebsiteOptions): SeedStep {
  return { id: 'website', async run(context) {
    const service = createWebsiteService(options), scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
    const actor = { gymId: context.gymId, actor: { kind: 'system' as const } };
    let current = await service.settings(context.gymId);
    // Preserve an owner's edits, and resume after either upload if seeding was interrupted.
    if (!current.photos.length) {
      const bytes = await readFile(demoWebsitePhotoUrl);
      current = await service.uploadPhoto(actor, { revision: current.revision, contentType: 'image/jpeg',
        base64: bytes.toString('base64'), alt: 'Sunlit training mats in a sample martial arts academy' });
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
    if (!gym.websiteEnabled || noAddress)
      await settings.update(actor, 'general', { revision: gym.revision, websiteEnabled: true, ...(noAddress ? { address: demoWebsite.address } : {}) });
    await scope(context.gymId, tx => writeAudit(tx, { gymId: context.gymId, actorKind: 'system', action: websitePublished,
      targetType: 'gym', targetId: context.gymId, after: { websiteEnabled: true }, occurredAt: clock.now() }));
  } };
}
