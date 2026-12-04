// SPDX-License-Identifier: AGPL-3.0-only
/* global Image, OffscreenCanvas -- used only inside the page Chromium renders in */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

/**
 * The demo gym's sample member avatars: flat head-and-shoulders illustrations drawn here as SVG from a few shapes and
 * colours, never from a photo of anyone. Each is a fictional sample member's avatar in the demo seed.
 * @typedef {{ file: string; background: string; skin: string; hair: string; shirt: string;
 *   style: 'short' | 'fade' | 'long' | 'bun' | 'scarf' | 'curly' | 'bob' | 'tousled'; beard?: boolean; glasses?: boolean }} Avatar
 * @type {readonly Avatar[]}
 */
export const avatars = [
  { file: 'jonas.webp', background: '#ccfbf1', skin: '#c68a5e', hair: '#2b1d14', shirt: '#0f766e', style: 'short', beard: true },
  { file: 'tobi.webp', background: '#dbeafe', skin: '#7a4b2a', hair: '#151515', shirt: '#1d4ed8', style: 'fade' },
  { file: 'tom.webp', background: '#e5e7eb', skin: '#f1c7a5', hair: '#8b5a2b', shirt: '#4b5563', style: 'short', glasses: true },
  { file: 'rosa.webp', background: '#ede9fe', skin: '#c98b62', hair: '#1f1410', shirt: '#7c3aed', style: 'bun' },
  { file: 'aisha.webp', background: '#cffafe', skin: '#a86b45', hair: '#0e7490', shirt: '#155e75', style: 'scarf' },
  { file: 'daniel.webp', background: '#dcfce7', skin: '#eac096', hair: '#111827', shirt: '#15803d', style: 'short', glasses: true },
  { file: 'bruno.webp', background: '#ffedd5', skin: '#b77a4f', hair: '#2d1b10', shirt: '#ea580c', style: 'curly' },
  { file: 'maya.webp', background: '#e0f2fe', skin: '#f6d3b5', hair: '#d9a54f', shirt: '#0369a1', style: 'long' },
  { file: 'elena.webp', background: '#ffe4e6', skin: '#efc4a4', hair: '#a3a3a3', shirt: '#9f1239', style: 'bob', glasses: true },
  { file: 'alex.webp', background: '#fef3c7', skin: '#e3a97f', hair: '#a0522d', shirt: '#0f766e', style: 'tousled' },
];

/** Hair drawn behind the head, then in front of it, for each style. */
const hairBehind = {
  long: 'M42 72 C40 30 120 30 118 72 L124 122 C106 130 54 130 36 122 Z',
  bun: 'M80 14 a14 14 0 1 0 0.1 0 Z',
  scarf: 'M42 70 C42 22 118 22 118 70 L126 132 C104 142 56 142 34 132 Z',
  bob: 'M44 70 C42 30 118 30 116 70 L118 98 C104 104 56 104 42 98 Z',
};
const hairFront = {
  short: 'M50 64 C46 34 70 26 84 28 C104 30 116 42 110 64 C104 50 94 44 80 44 C66 44 56 50 50 64 Z',
  fade: 'M52 58 C52 36 68 30 80 30 C92 30 108 36 108 58 C100 48 92 44 80 44 C68 44 60 48 52 58 Z',
  long: 'M50 66 C46 34 70 28 82 30 C102 30 114 42 110 66 C100 50 92 42 76 44 C66 46 56 54 50 66 Z',
  bun: 'M50 62 C48 36 68 28 80 28 C92 28 112 36 110 62 C102 48 92 42 80 42 C68 42 58 48 50 62 Z',
  scarf: 'M48 64 C48 30 112 30 112 64 C104 46 94 40 80 40 C66 40 56 46 48 64 Z',
  curly: '',
  bob: 'M50 66 C46 34 70 28 84 30 C104 32 116 44 110 68 C98 54 86 46 70 46 C62 48 54 56 50 66 Z',
  tousled: 'M50 62 L54 40 L62 46 L66 30 L76 40 L84 26 L92 40 L102 32 L104 46 L112 44 L110 62 C102 50 92 44 80 44 C68 44 58 50 50 62 Z',
};
const curls = [[56, 48], [66, 38], [78, 34], [90, 36], [101, 42], [108, 52], [52, 58], [72, 42], [86, 42]];

/** One avatar as a 160 × 160 SVG. */
export function avatarSvg(avatar) {
  const { skin, hair, shirt, background, style } = avatar, ink = '#1f2937';
  const parts = [
    `<rect width="160" height="160" fill="${background}"/>`,
    hairBehind[style] ? `<path d="${hairBehind[style]}" fill="${hair}"/>` : '',
    `<path d="M18 160 C18 122 48 106 80 106 C112 106 142 122 142 160 Z" fill="${shirt}"/>`,
    style === 'scarf' ? '' : `<path d="M68 88 H92 V110 C86 116 74 116 68 110 Z" fill="${skin}"/>`,
    style === 'scarf' ? '' : `<circle cx="50" cy="72" r="7" fill="${skin}"/><circle cx="110" cy="72" r="7" fill="${skin}"/>`,
    `<ellipse cx="80" cy="70" rx="30" ry="34" fill="${skin}"/>`,
    style === 'curly' ? curls.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="11" fill="${hair}"/>`).join('') : '',
    hairFront[style] ? `<path d="${hairFront[style]}" fill="${hair}"/>` : '',
    avatar.beard ? `<path d="M52 76 C54 104 66 108 80 108 C94 108 106 104 108 76 C104 92 96 96 80 96 C64 96 56 92 52 76 Z" fill="${hair}"/>` : '',
    `<path d="M63 62 Q69 58 75 62 M85 62 Q91 58 97 62" stroke="${ink}" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
    `<circle cx="69" cy="71" r="3.4" fill="${ink}"/><circle cx="91" cy="71" r="3.4" fill="${ink}"/>`,
    avatar.glasses ? `<g stroke="${ink}" stroke-width="2.5" fill="none"><circle cx="69" cy="71" r="9"/><circle cx="91" cy="71" r="9"/><path d="M78 71 H82"/></g>` : '',
    `<path d="M70 ${avatar.beard ? 88 : 86} Q80 ${avatar.beard ? 95 : 94} 90 ${avatar.beard ? 88 : 86}" stroke="${avatar.beard ? '#f8fafc' : ink}" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="160" height="160">${parts.join('')}</svg>`;
}

/** Draws every avatar at `size` px in Chromium and writes it to the demo assets as WebP, printing each file's SHA-256. */
async function render(size = 192) {
  const destination = new URL('../../apps/server/src/assets/demo/avatars/', import.meta.url);
  await mkdir(destination, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const avatar of avatars) {
      const bytes = Buffer.from(await page.evaluate(async ({ svg, size }) => {
        const image = new Image();
        image.src = 'data:image/svg+xml;base64,' + btoa(svg);
        await image.decode();
        const canvas = new OffscreenCanvas(size, size);
        canvas.getContext('2d').drawImage(image, 0, 0, size, size);
        return Array.from(new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality: 0.86 })).arrayBuffer()));
      }, { svg: avatarSvg(avatar), size }));
      await writeFile(new URL(avatar.file, destination), bytes);
      console.log(`${avatar.file} ${bytes.length} bytes sha256 ${createHash('sha256').update(bytes).digest('hex')}`);
    }
  } finally { await browser.close(); }
}

if (import.meta.main) await render();
