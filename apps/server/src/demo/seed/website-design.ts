// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { forGym, websiteDesigns } from '@plaingym/db';
import { demoWebsitePhotoUrl } from '../../assets.js';
import { createDesignService, type DesignOptions } from '../../modules/website/design.service.js';
import type { SeedStep } from './index.js';

/** The sample design's stylesheet: it loads after the default theme and uses its one uploaded photo. */
export const sampleDesignCss = `/* A sample design. It loads after the default theme, so it only changes a few details. */
h1, h2 { letter-spacing: -0.01em; }
header { border-bottom: 3px solid var(--color-primary); }
footer {
  background-image: linear-gradient(rgba(17, 24, 39, 0.78), rgba(17, 24, 39, 0.78)), url(mats.jpg);
  background-size: cover;
  background-position: center;
  color: #ffffff;
}
footer a { color: #ffffff; }
`;

/**
 * One sample website design, left as a draft for the owner to preview and publish: a short stylesheet and the demo's
 * website photo as its asset. It uses the trusted seed upload resolver, never the visitor upload allowance, and runs
 * once: a gym that has any design (one the owner made or discarded and replaced) keeps what it has on a retry.
 */
export function websiteDesignSeed(options: DesignOptions): SeedStep {
  return { id: 'website-design', kind: 'shared', async run(context) {
    const scope = options.scope ?? forGym, service = createDesignService(options);
    const actor = { gymId: context.gymId, actor: { kind: 'system' as const } };
    const [existing] = await scope(context.gymId, tx => tx.select({ id: websiteDesigns.id, cssKey: websiteDesigns.cssKey }).from(websiteDesigns).limit(1));
    // A retry after the photo was stored but before the stylesheet was saves the stylesheet to that draft.
    if (existing?.cssKey) return;
    let state = await service.state(context.gymId);
    if (!state.draft?.assets.some(asset => asset.name === 'mats.jpg'))
      state = await service.uploadAsset(actor, { revision: state.draft?.revision ?? null, name: 'mats.jpg', base64: (await readFile(demoWebsitePhotoUrl)).toString('base64') });
    if (!state.draft) return;
    await service.save(actor, { revision: state.draft.revision, mode: 'extend', css: sampleDesignCss });
  } };
}
