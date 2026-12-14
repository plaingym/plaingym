// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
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
 * The sample design's extra page: the gym's own words around the app's schedule and plans, which stay live. The page's
 * own buttons follow it, so its text needs no links of its own.
 */
export const samplePage = {
  slug: 'first-class', title: 'Your first class',
  html: `<h2>New to {{gym.name}}?</h2>
<p>Come as you are: comfortable clothes and a water bottle are all you need. Arrive ten minutes early and a coach will show you around.</p>
<img src="mats.jpg" alt="The training floor">
<h3>Pick a class</h3>
{{schedule}}
<h3>When you're ready to join</h3>
{{plans}}
`,
};

/**
 * One sample website design, left as a draft for the owner to preview and publish: a short stylesheet, the demo's
 * website photo as its asset and one extra page. It uses the trusted seed upload resolver, never the visitor upload
 * allowance. A retry finishes the draft where it stopped, and a gym with a published design keeps what it has.
 */
export function websiteDesignSeed(options: DesignOptions): SeedStep {
  return { id: 'website-design', kind: 'shared', async run(context) {
    const service = createDesignService(options), actor = { gymId: context.gymId, actor: { kind: 'system' as const } };
    let state = await service.state(context.gymId);
    if (state.published || state.previous) return;
    if (!state.draft?.assets.some(asset => asset.name === 'mats.jpg'))
      state = await service.uploadAsset(actor, { revision: state.draft?.revision ?? null, name: 'mats.jpg', base64: (await readFile(demoWebsitePhotoUrl)).toString('base64') });
    if (!state.draft) return;
    if (!state.draft.cssBytes) state = await service.save(actor, { revision: state.draft.revision, mode: 'extend', css: sampleDesignCss });
    if (state.draft && !state.draft.pages.length) await service.savePage(actor, { revision: state.draft.revision, ...samplePage });
  } };
}
