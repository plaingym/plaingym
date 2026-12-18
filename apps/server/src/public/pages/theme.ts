// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The gym's brand as a stylesheet of CSS custom properties, for the screens that take no uploaded CSS or HTML: the
 * public pages, signed links, the displays and timer screens, the member portal and the kiosk. Only validated colors
 * and listed names ever enter the CSS.
 */
import { brandFonts, brandPalettes, brandSurfaces, channelLuminance, channels, contrast, hasBrandTokens, isHexColor,
  luminance, readsAs, textContrast, toHex, uploadedFontId, type BrandCorner, type BrandFont, type BrandScheme } from '@plaingym/shared/brand';
import type { GymBranding } from '@plaingym/shared/contracts';

/** `page`: public pages and signed links; `display`: the gym's displays and timer screens; `app`: portal and kiosk. */
export const brandScreens = ['page', 'display', 'app'] as const;
export type BrandScreen = (typeof brandScreens)[number];

/** The light or dark look a screen is fixed to by the gym's choices, whatever the device prefers; none follows it. */
export function brandScheme(branding: GymBranding, screen: BrandScreen = 'page'): BrandScheme | undefined {
  const surfaces = brandSurfaces(branding).scheme;
  return screen === 'display' ? branding.displayScheme ?? surfaces : surfaces;
}

const black = '#000000', white = '#ffffff';
const mix = (from: string, to: string, share: number) => {
  const end = channels(to);
  return toHex(channels(from).map((channel, i) => Math.round(channel * (1 - share) + end[i]! * share)));
};
const meets = (color: string, surfaces: readonly string[], ratio: number) => surfaces.every((surface) => contrast(color, surface) >= ratio);
/** `color` darkened on light surfaces, or lightened on dark ones, as little as `ratio` against all of them needs. */
function readable(color: string, scheme: BrandScheme, surfaces: readonly string[], ratio: number): string {
  const end = scheme === 'light' ? black : white;
  for (let step = 0; step <= 255; step++) {
    const next = mix(color, end, step / 255);
    if (meets(next, surfaces, ratio)) return next;
  }
  return end;
}
/**
 * `color` brightened by `step`: every channel scaled up together, which keeps the hue and saturation, then, once the
 * strongest is full, mixed with white. Mixing with white from the start would grey a dark color.
 */
function brightened(color: number[], step: number) {
  const peak = Math.max(...color), room = peak ? 255 - peak : 0;
  const mixed = Math.max(0, step - room) / 255;
  return color.map((channel) => {
    const scaled = peak ? channel * (peak + Math.min(step, room)) / peak : 0;
    return Math.round(scaled + (255 - scaled) * mixed);
  });
}
type Tokens = Record<string, string>;
const primaryTokens = (color: string, brightness: number): Tokens =>
  ({ primary: color, 'primary-foreground': brightness > 0.179 ? black : white });
/** The brand color as the primary button color on light surfaces: at least 3:1 against them. */
function lightPrimary(primary: string, surfaces: readonly string[]): Tokens {
  const maximum = (Math.min(...surfaces.map(luminance)) + 0.05) / 3 - 0.05;
  const original = channels(primary);
  let brightness = luminance(primary), color = primary;
  // Check the rounded sRGB channels that the browser will actually render.
  for (let step = 1; brightness > maximum; step++) {
    const mixed = original.map((channel) => Math.round(channel * (255 - step) / 255));
    brightness = channelLuminance(mixed);
    color = toHex(mixed);
  }
  return primaryTokens(color, brightness);
}
/**
 * The brand color on dark surfaces: text contrast against them. A color that has to be lightened goes as far as the
 * app's own dark primary: at the text minimum its button looks disabled.
 */
function darkPrimary(primary: string, surfaces: readonly string[]): Tokens {
  const lightest = Math.max(...surfaces.map(luminance));
  const original = channels(primary);
  let brightness = luminance(primary), color = primary;
  // Every color under 7:1 is lifted to it, so one just above the text minimum isn't left dimmer than a darker one.
  const target = 7 * (lightest + 0.05) - 0.05;
  for (let step = 1; brightness < target; step++) {
    const lifted = brightened(original, step);
    brightness = channelLuminance(lifted);
    color = toHex(lifted);
  }
  return primaryTokens(color, brightness);
}
const primaryFor = (scheme: BrandScheme, primary: string, surfaces: readonly string[]) =>
  scheme === 'light' ? lightPrimary(primary, surfaces) : darkPrimary(primary, surfaces);

/**
 * The accent color: headings, and the soft fill behind highlighted items. The fill is left as it was when the palette's
 * text wouldn't read on it.
 */
function accentTokens(scheme: BrandScheme, accent: string, background: string, card: string): Tokens {
  const palette = brandPalettes[scheme], fill = mix(card, accent, 0.14);
  const reads = readsAs(scheme, fill) && meets(palette['secondary-foreground'], [fill], textContrast)
    && meets(palette['accent-foreground'], [fill], textContrast);
  return { 'brand-accent': readable(accent, scheme, [background, card], textContrast), ...(reads ? { secondary: fill, accent: fill } : {}) };
}

const declarations = (tokens: Tokens) => Object.entries(tokens).map(([name, value]) => `--color-${name}:${value}`).join(';');

/** The brand over the app's own surfaces, which follow the device (or the class a screen is fixed to). */
function followingColors(branding: GymBranding): string {
  const tokensFor = (scheme: BrandScheme): Tokens => {
    const palette = brandPalettes[scheme], surfaces = [palette.background, palette.card];
    return {
      ...(isHexColor(branding.primaryColor) ? primaryFor(scheme, branding.primaryColor, surfaces) : {}),
      ...(isHexColor(branding.accentColor) ? accentTokens(scheme, branding.accentColor, palette.background, palette.card) : {}),
    };
  };
  const light = tokensFor('light');
  if (!Object.keys(light).length) return '';
  // A fill only the light palette takes would reach dark screens from `:root`, which comes after the shared
  // stylesheet's dark palette: the dark block repeats that palette's own fill.
  const darkTokens = tokensFor('dark');
  for (const name of ['secondary', 'accent'] as const) if (light[name] && !darkTokens[name]) darkTokens[name] = brandPalettes.dark[name];
  const dark = declarations(darkTokens);
  return `:root{${declarations(light)}}@media screen{.dark{${dark}}}@media screen and (prefers-color-scheme: dark){.theme-system{${dark}}}`;
}

/** Tailwind's `amber-600`, as the built stylesheet renders it. */
const warningAmber = '#e17100';

/** The whole palette over the gym's own background and surface, the same on every device. */
function chosenColors(branding: GymBranding, scheme: BrandScheme): string {
  const palette = brandPalettes[scheme];
  const background = isHexColor(branding.backgroundColor) ? branding.backgroundColor : palette.background;
  // A background without a surface color gives its cards a slightly lifted shade of it.
  const lifted = isHexColor(branding.backgroundColor) ? mix(background, white, scheme === 'light' ? 0.6 : 0.04) : palette.card;
  const card = isHexColor(branding.surfaceColor) ? branding.surfaceColor : readsAs(scheme, lifted) ? lifted : background;
  const surfaces = [background, card];
  const shade = (share: number) => {
    const color = mix(card, palette.foreground, share);
    return readsAs(scheme, color) && contrast(palette['secondary-foreground'], color) >= textContrast ? color : card;
  };
  const primary = primaryFor(scheme, isHexColor(branding.primaryColor) ? branding.primaryColor : palette.primary, surfaces);
  const tokens: Tokens = {
    ...palette, background, card, muted: shade(0.06), secondary: shade(0.09), accent: shade(0.09),
    border: readable(palette.border, scheme, surfaces, 3), input: readable(palette.input, scheme, surfaces, 3),
    ring: readable(primary.primary!, scheme, surfaces, 3), ...primary,
    ...(isHexColor(branding.accentColor) ? accentTokens(scheme, branding.accentColor, background, card) : {}),
    // The timer screen's clock in its last seconds is Tailwind's amber, not a palette color: as large text it needs 3:1.
    ...(scheme === 'light' ? { 'amber-600': readable(warningAmber, scheme, surfaces, 3) } : {}),
  };
  const rules = `:root,.light,.dark,.theme-system{color-scheme:${scheme};${declarations(tokens)}}`;
  // Printed pages keep the light palette.
  return scheme === 'dark' ? `@media screen{${rules}}` : rules;
}

/** The variable fonts served from `/public/pages/fonts/`, in the two subsets the app ships. */
const fontSubsets = {
  latin: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
  'latin-ext': 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C4,U+2113,U+2C60-2C7F,U+A720-A7FF',
} as const;
export const brandFontFiles: readonly string[] = brandFonts.flatMap((font) => Object.keys(fontSubsets).map((subset) => `${font}-${subset}.woff2`));
const fontStacks: Readonly<Record<BrandFont, string>> = {
  inter: "'Brand inter',ui-sans-serif,system-ui,sans-serif", lora: "'Brand lora',ui-serif,Georgia,serif",
  oswald: "'Brand oswald',ui-sans-serif,system-ui,sans-serif", atkinson: "'Brand atkinson',ui-sans-serif,system-ui,sans-serif",
};
const listedFont = (font: unknown): font is BrandFont => (brandFonts as readonly unknown[]).includes(font);
/** The last part of an uploaded brand font's key, which names it in its public address. */
export function brandFontVersion(key: string): string | undefined {
  return /\/brand\/fonts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(key)?.[1];
}
interface Face { readonly stack: string; readonly rules: string }
/** A chosen font's family list and `@font-face` rules; none for a font that isn't listed or whose upload is missing. */
function face(choice: string | null | undefined, uploaded: GymBranding['uploadedFonts']): Face | undefined {
  if (listedFont(choice)) return { stack: fontStacks[choice], rules: Object.entries(fontSubsets).map(([subset, range]) =>
    `@font-face{font-family:'Brand ${choice}';font-style:normal;font-weight:100 900;font-display:swap;`
    + `src:url(/public/pages/fonts/${choice}-${subset}.woff2) format('woff2');unicode-range:${range}}`).join('') };
  // Only the ID, checked to be hex, reaches the CSS: never the uploaded file's name.
  const id = uploadedFontId(choice), stored = uploaded?.find((font) => font.id === id);
  const version = stored && brandFontVersion(stored.key);
  if (!id || !version) return undefined;
  // No weight or character range: the file says what it holds, and the next family covers the rest.
  return { stack: `'Brand upload ${id}',ui-sans-serif,system-ui,sans-serif`,
    rules: `@font-face{font-family:'Brand upload ${id}';font-display:swap;src:url(/public/pages/brand-font/${version}) format('woff2')}` };
}
function fonts({ headingFont, bodyFont, uploadedFonts }: GymBranding): string {
  const heading = face(headingFont, uploadedFonts), body = face(bodyFont, uploadedFonts);
  return [...new Set([heading?.rules, body?.rules])].join('')
    + (body ? `:root{--font-sans:${body.stack}}@layer base{html{font-family:var(--font-sans)}}` : '')
    + (heading ? `@layer base{h1,h2,h3,legend{font-family:${heading.stack}}}` : '');
}

/** The radius behind each of the `rounded-*` utilities; unset keeps the app's. */
const radii: Readonly<Record<BrandCorner, readonly string[]>> = {
  square: ['0', '0', '0', '0', '0'], small: ['2px', '3px', '4px', '6px', '8px'], large: ['8px', '12px', '16px', '24px', '32px'],
};
function corners({ cornerRadius }: GymBranding): string {
  if (!cornerRadius || !Object.hasOwn(radii, cornerRadius)) return '';
  const names = ['sm', 'md', 'lg', 'xl', '2xl'];
  return `:root{${radii[cornerRadius].map((size, i) => `--radius-${names[i]}:${size}`).join(';')}}`;
}

/** The last part of a display background's key, which names it in its public address. */
export function displayBackgroundVersion(key: string | null | undefined): string | undefined {
  return /\/brand\/display\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(key ?? '')?.[1];
}
/** The displays' background image, under a wash of the background color so the text on it stays readable. */
function backdrop({ displayBackgroundKey }: GymBranding): string {
  const version = displayBackgroundVersion(displayBackgroundKey);
  if (!version) return '';
  const wash = 'color-mix(in srgb,var(--color-background) 86%,transparent)';
  return `@media screen{body{background-image:linear-gradient(${wash},${wash}),url(/public/pages/display-background/${version});`
    + 'background-size:cover;background-position:center;background-attachment:fixed}}';
}

/**
 * The stylesheet for one kind of screen, loaded after the shared one. A gym with only a primary color gets just the
 * two primary color tokens on its public pages and displays, and nothing at all in the portal and kiosk.
 */
export function brandCss(branding: GymBranding, screen: BrandScreen = 'page'): string {
  if (screen === 'app' && !hasBrandTokens(branding)) return '';
  const surfaces = brandSurfaces(branding).scheme;
  // A display fixed to the other scheme than the gym's surfaces keeps the app's own surfaces for that scheme.
  const colors = surfaces && surfaces === brandScheme(branding, screen) ? chosenColors(branding, surfaces) : followingColors(branding);
  const heading = isHexColor(branding.accentColor) ? '@layer base{h1,h2{color:var(--color-brand-accent)}}' : '';
  // Colors that fix the portal light or dark leave its light or dark choice nothing to do.
  const fixed = screen === 'app' && surfaces ? '[data-theme-choice]{display:none}' : '';
  return colors + heading + fonts(branding) + corners(branding) + fixed + (screen === 'display' ? backdrop(branding) : '');
}

/** The stylesheet of a gym that chose only a primary color: the color tokens, adjusted for contrast. */
export const themeCss = (primary: string | null) => brandCss({ primaryColor: primary });
