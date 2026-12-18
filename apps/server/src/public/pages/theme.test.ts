// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { brandPalettes } from '@plaingym/shared/brand';
import type { GymBranding } from '@plaingym/shared/contracts';
import { themeCss } from './page.js';
import { brandCss, brandFontFiles, brandScheme, displayBackgroundVersion } from './theme.js';

it('measures dark contrast against the dark surfaces in the shared stylesheet', () => {
  const css = readFileSync(fileURLToPath(new URL('../../../../web/src/app/styles.css', import.meta.url)), 'utf8');
  const blocks = [...css.matchAll(/(?:\.dark|\.theme-system) \{([^}]*--color-background[^}]*)\}/g)].map(match => match[1]!);
  expect(blocks).toHaveLength(2);
  for (const block of blocks) {
    expect(block).toMatch(/--color-background: #0c1514;/);
    expect(block).toMatch(/--color-card: #111d1c;/);
  }
});

function luminance(hex: string) {
  const weights = [0.2126, 0.7152, 0.0722];
  return [1, 3, 5].reduce((sum, offset, i) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return sum + weights[i]! * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
}

function contrast(a: string, b: string) {
  const one = luminance(a) + 0.05, two = luminance(b) + 0.05;
  return Math.max(one, two) / Math.min(one, two);
}

it.each([
  ['navy', '#08152E', '#08152E', true],
  ['black', '#000000', '#000000', true],
  ['pale yellow', '#fff9a8', '#9a9665', false],
  ['mid-tone', '#6587a8', '#6587a8', true],
] as const)('gives %s accessible light and dark tokens', (_name, primary, expectedLight, darkAdjusted) => {
  const css = themeCss(primary);
  const rule = /--color-primary:(#[0-9a-f]{6});--color-primary-foreground:(#[0-9a-f]{6})/i;
  const light = css.match(new RegExp('^:root\\{' + rule.source, 'i'));
  const dark = css.match(new RegExp('@media screen\\{\\.dark\\{' + rule.source, 'i'));
  const device = css.match(new RegExp('@media screen and \\(prefers-color-scheme: dark\\)\\{\\.theme-system\\{' + rule.source, 'i'));
  expect(light?.[1]).toBe(expectedLight);
  expect(contrast(light![1]!, '#ffffff')).toBeGreaterThanOrEqual(3);
  expect(contrast(light![1]!, light![2]!)).toBeGreaterThanOrEqual(4.5);
  expect(device?.slice(1)).toEqual(dark?.slice(1));
  const [, darkPrimary, darkForeground] = dark!;
  expect(darkPrimary !== primary).toBe(darkAdjusted);
  for (const surface of ['#0c1514', '#111d1c']) expect(contrast(darkPrimary!, surface)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(darkPrimary!, darkForeground!)).toBeGreaterThanOrEqual(4.5);
});

it.each(['#155e55', '#08152E', '#7a1020'])('lifts a dark brand color %s to a bright dark primary that keeps its hue', (primary) => {
  const [, lifted, foreground] = themeCss(primary).match(/\.dark\{--color-primary:(#[0-9a-f]{6});--color-primary-foreground:(#[0-9a-f]{6})/i)!;
  // Bright enough not to read as a disabled button.
  for (const surface of ['#0c1514', '#111d1c']) expect(contrast(lifted!, surface)).toBeGreaterThanOrEqual(7);
  expect(contrast(lifted!, foreground!)).toBeGreaterThanOrEqual(4.5);
  // The channels keep their order, and stay apart: not greyed.
  const channels = (hex: string) => [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
  const order = (hex: string) => [0, 1, 2].sort((a, b) => channels(hex)[a]! - channels(hex)[b]!);
  expect(order(lifted!)).toEqual(order(primary));
  expect(Math.max(...channels(lifted!)) - Math.min(...channels(lifted!))).toBeGreaterThanOrEqual(100);
});

// Measured against the lighter dark surface (#111d1c): just under the 4.5:1 text minimum, between it and 7:1, and above 7:1.
it.each([
  ['just under 4.5:1', '#5a7fa0', true],
  ['just over 4.5:1', '#6587a8', true],
  ['between 4.5:1 and 7:1', '#7fa3c4', true],
  ['above 7:1', '#8aaed0', false],
] as const)('lifts a dark brand color %s to 7:1 and leaves one already there as saved', (_band, primary, lifted) => {
  const [, dark] = themeCss(primary).match(/\.dark\{--color-primary:(#[0-9a-f]{6});/i)!;
  for (const surface of ['#0c1514', '#111d1c']) expect(contrast(dark!, surface)).toBeGreaterThanOrEqual(7);
  expect(dark !== primary).toBe(lifted);
  if (lifted) expect(contrast(primary, '#111d1c')).toBeLessThan(7);
});

it.each([null, '', '#12a', '#00112233', '#001122}', 'red; background:url(https://invalid.example)'])('rejects invalid brand color %s', value => {
  expect(themeCss(value)).toBe('');
});

describe('brand tokens', () => {
  const image = '01900000-0000-7000-8000-000000000001/brand/display/01900000-0000-7000-8000-0000000000aa';
  const tokens = (css: string, selector: string) => Object.fromEntries([...css.slice(css.indexOf(selector)).split('}')[0]!
    .matchAll(/--color-([a-z-]+):(#[0-9a-f]{6})/g)].map(match => [match[1]!, match[2]!]));

  it('repeats the palettes of the shared stylesheet', () => {
    const css = readFileSync(fileURLToPath(new URL('../../../../web/src/app/styles.css', import.meta.url)), 'utf8');
    const read = (block: string) => Object.fromEntries([...block.matchAll(/--color-([a-z-]+): (#[0-9a-f]{6});/g)].map(match => [match[1]!, match[2]!]));
    expect(read(css.match(/@theme \{([^}]*)\}/)![1]!)).toEqual(brandPalettes.light);
    expect(read(css.match(/\.theme-system \{([^}]*--color-background[^}]*)\}/)![1]!)).toEqual(brandPalettes.dark);
  });

  it('changes nothing for a gym with only a primary color', () => {
    const branding: GymBranding = { primaryColor: '#6587a8', logoKey: 'logo', accentColor: null };
    expect(brandCss(branding)).toBe(themeCss('#6587a8'));
    expect(brandCss(branding, 'display')).toBe(themeCss('#6587a8'));
    expect(brandCss(branding, 'app')).toBe('');
    expect(brandCss(branding)).toMatch(/^:root\{[^}]+\}@media screen\{\.dark\{[^}]+\}\}@media screen and \(prefers-color-scheme: dark\)\{\.theme-system\{[^}]+\}\}$/);
    expect(brandCss({})).toBe('');
    expect(brandScheme(branding, 'display')).toBeUndefined();
  });

  it.each(['#ffff00', '#00ffff', '#9a3412'])('adjusts the accent %s until it reads on both of the app\'s surfaces, leaving them alone', (accentColor) => {
    const css = brandCss({ accentColor }, 'app'), root = tokens(css, ':root{');
    for (const [selector, palette] of [[':root{', brandPalettes.light], ['.dark{', brandPalettes.dark]] as const) {
      const found = tokens(css, selector);
      for (const surface of [palette.background, palette.card]) expect(contrast(found['brand-accent']!, surface)).toBeGreaterThanOrEqual(4.5);
      expect(found).not.toHaveProperty('background');
      // The brand's `:root` comes after the shared stylesheet's dark palette, so on a dark screen it wins unless repeated.
      const shown = { ...palette, ...root, ...found };
      expect(contrast(palette['secondary-foreground'], shown.secondary)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(palette['accent-foreground'], shown.accent)).toBeGreaterThanOrEqual(4.5);
    }
    expect(css).toContain('h1,h2{color:var(--color-brand-accent)}');
    expect(css).not.toContain('data-theme-choice');
  });

  it.each([
    ['light', { backgroundColor: '#fff7ed', surfaceColor: '#ffffff', primaryColor: '#ffee00', accentColor: '#f0f0f0' }],
    ['dark', { backgroundColor: '#1a0f2e', primaryColor: '#08152e', accentColor: '#101010' }],
  ] as const)('fixes every screen %s for the gym\'s own surfaces, with all text readable', (scheme, branding) => {
    for (const screen of ['page', 'display', 'app'] as const) {
      const css = brandCss(branding, screen), found = tokens(css, ':root,');
      expect(css).toContain(`color-scheme:${scheme}`);
      expect(found.background).toBe(branding.backgroundColor);
      for (const surface of [found.background!, found.card!]) {
        for (const text of ['foreground', 'muted-foreground', 'destructive', 'success', 'warning', 'brand-accent'])
          expect(contrast(found[text]!, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        for (const outline of ['border', 'input', 'ring']) expect(contrast(found[outline]!, surface), outline).toBeGreaterThanOrEqual(3);
        expect(contrast(found.primary!, surface)).toBeGreaterThanOrEqual(3);
      }
      expect(contrast(found['secondary-foreground']!, found.secondary!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(found['primary-foreground']!, found.primary!)).toBeGreaterThanOrEqual(4.5);
      expect(css.includes('[data-theme-choice]{display:none}')).toBe(screen === 'app');
      expect(brandScheme(branding, screen)).toBe(scheme);
    }
  });

  it('keeps the timer\'s warning clock readable on the gym\'s own light background', () => {
    for (const backgroundColor of ['#ffffff', '#dcdcdc']) {
      const found = Object.fromEntries([...brandCss({ backgroundColor }, 'display').matchAll(/--color-([a-z0-9-]+):(#[0-9a-f]{6})/g)].map(match => [match[1]!, match[2]!]));
      expect(found.background).toBe(backgroundColor);
      for (const surface of [found.background!, found.card!]) expect(contrast(found['amber-600']!, surface)).toBeGreaterThanOrEqual(3);
    }
  });

  it('serves the chosen fonts from the app and sets the corner rounding', () => {
    const css = brandCss({ headingFont: 'oswald', bodyFont: 'inter', cornerRadius: 'square' }, 'app');
    expect(css).toContain("@font-face{font-family:'Brand oswald'");
    expect(css).toContain('url(/public/pages/fonts/inter-latin-ext.woff2)');
    expect(css).toContain("--font-sans:'Brand inter'");
    expect(css).toContain("h1,h2,h3,legend{font-family:'Brand oswald'");
    expect(css).toContain('--radius-lg:0');
    expect(css).not.toMatch(/url\((?!\/public\/pages\/fonts\/)/);
    expect(brandCss({ cornerRadius: 'large' })).toContain('--radius-lg:16px');
    for (const file of brandFontFiles) expect(existsSync(fileURLToPath(new URL('../../assets/brand-fonts/' + file, import.meta.url))), file).toBe(true);
  });

  it('gives the displays their own light or dark look and the background image', () => {
    const branding: GymBranding = { backgroundColor: '#ffffff', displayScheme: 'dark', displayBackgroundKey: image };
    expect(brandScheme(branding)).toBe('light');
    expect(brandScheme(branding, 'display')).toBe('dark');
    const css = brandCss(branding, 'display');
    // Light surfaces don't fit a dark display: it keeps the app's own dark ones.
    expect(css).not.toContain('color-scheme:light');
    expect(css).toContain('url(/public/pages/display-background/01900000-0000-7000-8000-0000000000aa)');
    for (const screen of ['page', 'app'] as const) expect(brandCss(branding, screen)).not.toContain('display-background');
    expect(displayBackgroundVersion('../brand/display/x')).toBeUndefined();
  });

  it('keeps anything that is not a listed value out of the stylesheet', () => {
    const hostile = 'red;}body{display:none';
    const css = brandCss({ accentColor: hostile, backgroundColor: hostile, surfaceColor: hostile, headingFont: hostile as 'inter',
      bodyFont: '__proto__' as 'inter', cornerRadius: 'constructor' as 'small', displayBackgroundKey: 'x/brand/display/)}body{' }, 'display');
    expect(css).toBe('');
  });
});
