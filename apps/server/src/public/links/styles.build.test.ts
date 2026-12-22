// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLinkStyles, linkStyleSources } from './styles.build.mjs';

const publicRoot = fileURLToPath(new URL('..', import.meta.url));
const names = (files: string[], root = publicRoot) => files.map(file => relative(root, file).split(sep).join('/'));

async function stylesheet(sources?: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'plaingym-styles-'));
  try {
    await buildLinkStyles(join(dir, 'links.css'), sources);
    return await readFile(join(dir, 'links.css'), 'utf8');
  } finally { await rm(dir, { recursive: true, force: true }); }
}

describe('public stylesheet sources', () => {
  it('scan exactly the files that render markup: every page.ts and *.page.ts under public, modules, demo, displays and timers, and the leaderboard\'s board styles', async () => {
    const sources: string[] = await linkStyleSources();
    const pages = (await readdir(publicRoot, { recursive: true })).filter(file => /(^|[\\/])([^\\/]+\.)?page\.ts$/.test(file));
    expect(names(sources.filter(file => file.startsWith(publicRoot)))).toEqual(names(pages.map(file => join(publicRoot, file)).sort()));
    expect(names(sources)).toEqual(['../areas/displays/documents.page.ts', '../areas/displays/hub.page.ts', '../areas/displays/leaderboard.page.ts',
      '../areas/displays/leaderboard.pips.ts', '../areas/displays/leaderboard.podium.ts', '../areas/displays/leaderboard.pulse.ts',
      '../areas/displays/leaderboard.race.ts', '../areas/displays/leaderboard.week-grid.ts', '../areas/health/build-label.ts', '../areas/staff/profiles.accept.ts', '../areas/timers/screen.page.ts', '../demo/copy.page.ts', '../demo/landing.page.ts', '../modules/website/site.page.ts', 'language.page.ts', 'links/page.ts','pages/join.page.ts', 'pages/page.ts', 'pages/privates.page.ts']);
  });

  it('compiles dark utilities for both the explicit and device-following classes', async () => {
    const css = await stylesheet([fileURLToPath(new URL('../../demo/landing.page.ts', import.meta.url))]);
    expect(css).toContain('.dark\\:bg-gray-950:where(.dark, .dark *)');
    expect(css).toContain('.dark\\:bg-gray-950:where(.theme-system, .theme-system *)');
    expect(css).toContain('@media screen');
    expect(css).toContain('@media screen and (prefers-color-scheme: dark)');
    expect(css).toContain('--color-background: #0c1514');
    expect(css).toContain('--color-foreground: #e6f0ee');
  });

  it("compiles the timer screen's large countdown and its phase colors, set by presence attributes", async () => {
    const css = await stylesheet([fileURLToPath(new URL('../../areas/timers/screen.page.ts', import.meta.url))]);
    for (const selector of ['.text-\\[22vw\\]', '.sm\\:text-\\[18vw\\]', '.group-data-warning\\:text-amber-600', '.group-data-rest\\:text-sky-700',
      '.group-data-paused\\:opacity-60', '.tabular-nums']) expect(css).toContain(selector);
  });

  it('compiles the classes that keep the rows of a stacked leaderboard whole and apart', async () => {
    const css = await stylesheet([fileURLToPath(new URL('../../areas/displays/leaderboard.page.ts', import.meta.url))]);
    for (const selector of ['.lg\\:data-stacked\\:columns-2', '.lg\\:in-data-stacked\\:mb-2', '.lg\\:in-data-stacked\\:break-inside-avoid'])
      expect(css).toContain(selector);
  });

  it("compiles the public disclosure's arbitrary variant that hides Safari's own marker", async () => {
    const css = await stylesheet([fileURLToPath(new URL('../pages/page.ts', import.meta.url))]);
    expect(css).toContain('::-webkit-details-marker');
  });

  it("compiles the variants that space, underline and number a design's extra pages at any depth, outside built-in blocks", async () => {
    const css = await stylesheet([fileURLToPath(new URL('../../modules/website/site.page.ts', import.meta.url))]);
    const skip = ':not(:where(:is(.pg-block)) *)';
    for (const element of ['section', 'article', 'aside', 'nav', 'blockquote', 'figure', 'li', 'dd', 'td', 'th'])
      expect(css).toContain(`:where(.\\[\\&_${element}\\]\\:not-in-\\[\\.pg-block\\]\\:space-y-4 ${element}${skip} > :not(:last-child)) {`);
    // A closed `details` still holds its content after the `summary`, so only an open one is spaced.
    expect(css).toContain(`:where(.\\[\\&_details\\[open\\]\\]\\:not-in-\\[\\.pg-block\\]\\:space-y-4 details[open]${skip} > :not(:last-child)) {`);
    expect(css).not.toContain(`details${skip} > :not(:last-child)`);
    // A block's own container is a `div`, so that rule skips it too.
    expect(css).toContain(`:where(.\\[\\&_div\\]\\:not-\\[\\.pg-block\\]\\:not-in-\\[\\.pg-block\\]\\:space-y-4 div:not(:is(.pg-block))${skip} > :not(:last-child)) {`);
    expect(css).toContain(`.\\[\\&_a\\]\\:not-in-\\[\\.pg-block\\]\\:underline a${skip} {`);
    for (const [type, style] of [['a', 'lower-alpha'], ['A', 'upper-alpha'], ['i', 'lower-roman'], ['I', 'upper-roman']]) {
      const selector = `.\\[\\&_ol\\[data-list\\=${type}\\]\\]\\:not-in-\\[\\.pg-block\\]\\:list-\\[${style}\\] ol[data-list=${type}]${skip} {`;
      expect(css).toContain(selector);
      expect(css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)))).toContain(`list-style-type: ${style};`);
    }
  });

  it("compiles the variants that give a design's extra pages their headings and lists at any depth, outside built-in blocks", async () => {
    const css = await stylesheet([fileURLToPath(new URL('../../modules/website/site.page.ts', import.meta.url))]);
    for (const [element, utility] of [['h1', 'text-3xl'], ['h1', 'font-bold'], ['h2', 'text-2xl'], ['h2', 'font-bold'], ['h3', 'text-xl'], ['h3', 'font-semibold'],
      ...['h4', 'h5', 'h6'].flatMap(h => [[h, 'text-lg'], [h, 'font-semibold']]),
      ['ol', 'list-decimal'], ['ol', 'pl-6'], ['ul', 'list-disc'], ['ul', 'pl-6']]) {
      // A descendant selector that skips everything inside a block, adding no specificity for that exception.
      expect(css).toContain(`.\\[\\&_${element}\\]\\:not-in-\\[\\.pg-block\\]\\:${utility} ${element}:not(:where(:is(.pg-block)) *) {`);
    }
  });

  it('keeps the staff invitation layout classes even without any other page', async () => {
    const source = fileURLToPath(new URL('../../areas/staff/profiles.accept.ts', import.meta.url));
    expect(await linkStyleSources()).toContain(source);
    const css = await stylesheet([source]);
    for (const selector of ['.max-w-md', '.sm\\:items-center', '.sm\\:p-6', '.w-full', '.space-y-6']) expect(css).toContain(selector);
  });

  it('compile a class only one page file uses, and miss it when that file drops out of the sources', async () => {
    // A test-only page tree, so no production markup has to carry a sentinel class.
    const root = await mkdtemp(join(tmpdir(), 'plaingym-public-'));
    try {
      await mkdir(join(root, 'pages'), { recursive: true }); await mkdir(join(root, 'links'), { recursive: true });
      await writeFile(join(root, 'pages/page.ts'), "export const a = 'max-w-full underline';\n");
      await writeFile(join(root, 'links/page.ts'), "export const b = 'underline';\n");
      const sources: string[] = await linkStyleSources(root), pageFile = join(root, 'pages/page.ts');
      expect(names(sources, root)).toEqual(['links/page.ts', 'pages/page.ts']);
      expect(await stylesheet(sources)).toContain('.max-w-full');
      const without = await stylesheet(sources.filter(file => file !== pageFile));
      expect(without).toContain('.underline');
      expect(without).not.toContain('.max-w-full');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('emit no CSS for a utility-named identifier that only a service, job or notice uses', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plaingym-public-'));
    try {
      const write = async (file: string, text: string) => { await mkdir(dirname(join(root, file)), { recursive: true }); await writeFile(join(root, file), text); };
      await write('pages/page.ts', "export const a = 'underline';\n");
      for (const file of ['pages/service.ts', 'pages/pages.jobs.ts', 'pages/notifications.ts', 'pages/service.test.ts']) await write(file, "export const b = 'italic';\n");
      const sources: string[] = await linkStyleSources(root);
      expect(names(sources, root)).toEqual(['pages/page.ts']);
      const css = await stylesheet(sources);
      expect(css).toContain('.underline');
      expect(css).not.toContain('.italic');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
