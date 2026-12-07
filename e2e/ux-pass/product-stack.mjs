// SPDX-License-Identifier: AGPL-3.0-only
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** A capture-only overlay on the UX pass's existing demo install and seed. */
export async function productOverlay(path = fileURLToPath(new URL('../coverage/product-compose.json', import.meta.url))) {
  if (process.env.CI) throw new Error('Product screenshots are captured by hand, never in CI');
  if (Number.isNaN(Date.parse(process.env.CAPTURE_CLOCK_INSTANT ?? ''))) throw new Error('CAPTURE_CLOCK_INSTANT must be an ISO instant');
  await writeFile(path, JSON.stringify({ services: { demo: {
    // Two ready copies satisfy the shared fixture without needing a later scheduler tick under frozen time.
    environment: { NODE_OPTIONS: '--max-old-space-size=256 --import=/capture-clock.mjs', DEMO_POOL_SIZE: '2',
      CAPTURE_CLOCK_INSTANT: process.env.CAPTURE_CLOCK_INSTANT,
      // A named flavour is the only one the capture's demo runs, so its showcase and copies are of that flavour. The
      // product page's own sets need a judo club too, for the packs picture.
      DEMO_FLAVOURS: process.env.CAPTURE_FLAVOUR || 'bjj,judo', DEMO_FLAVOUR_POOL_SIZE: '1' },
    volumes: [{ type: 'bind', source: fileURLToPath(new URL('./product-clock.mjs', import.meta.url)), target: '/capture-clock.mjs', read_only: true }],
  } } }));
  return path;
}
