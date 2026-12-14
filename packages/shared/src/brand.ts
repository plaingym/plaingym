// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The gym's brand tokens beyond its logo and primary color: what may be chosen, and when a chosen background or
 * surface color can still be read. The public pages, the display screens, the member portal and the kiosk use them.
 */

/** The bundled fonts a gym may choose for headings and body text. */
export const brandFonts = ['inter', 'lora', 'oswald', 'atkinson'] as const;
export type BrandFont = (typeof brandFonts)[number];
/**
 * A heading or body font that is one the gym uploaded to its website design (WOFF2): `upload:` and the first 32 hex
 * characters of the file's SHA-256.
 */
export const uploadedFontPattern = /^upload:([0-9a-f]{32})$/;
export const uploadedFontId = (value: unknown): string | undefined =>
  typeof value === 'string' ? uploadedFontPattern.exec(value)?.[1] : undefined;
export const uploadedFontChoice = (id: string) => 'upload:' + id;
/** The font families' own names, which aren't translated. */
export const brandFontNames: Readonly<Record<BrandFont, string>> = {
  inter: 'Inter', lora: 'Lora', oswald: 'Oswald', atkinson: 'Atkinson Hyperlegible Next',
};
/** Corner rounding; unset keeps the app's. */
export const brandCorners = ['square', 'small', 'large'] as const;
export type BrandCorner = (typeof brandCorners)[number];
export const brandSchemes = ['light', 'dark'] as const;
export type BrandScheme = (typeof brandSchemes)[number];

/**
 * The app's two palettes, as `apps/web/src/app/styles.css` declares them (a test compares the two). A gym's
 * background and surface replace `background` and `card`; the rest stays, so both must read under this text.
 */
export const brandPalettes = {
  light: {
    background: '#ffffff', foreground: '#172524', card: '#ffffff', 'card-foreground': '#172524',
    primary: '#155e55', 'primary-foreground': '#ffffff', secondary: '#e3eeec', 'secondary-foreground': '#123d38',
    muted: '#f1f5f4', 'muted-foreground': '#4b5f5c', accent: '#e3eeec', 'accent-foreground': '#123d38',
    destructive: '#b42318', 'destructive-foreground': '#ffffff', success: '#146c43', warning: '#8a5300',
    border: '#7d918d', input: '#6f827f', ring: '#0f766e',
  },
  dark: {
    background: '#0c1514', foreground: '#e6f0ee', card: '#111d1c', 'card-foreground': '#e6f0ee',
    primary: '#5ec9ba', 'primary-foreground': '#06201d', secondary: '#1b2b29', 'secondary-foreground': '#d7e7e4',
    muted: '#172422', 'muted-foreground': '#a8bdb9', accent: '#1b2b29', 'accent-foreground': '#d7e7e4',
    destructive: '#f97066', 'destructive-foreground': '#2a0a08', success: '#5fd58a', warning: '#fbbf24',
    border: '#526864', input: '#6a817c', ring: '#5ec9ba',
  },
} as const;
/** The palette's colors written as text straight on a background or a card. */
const textTokens = ['foreground', 'muted-foreground', 'destructive', 'success', 'warning'] as const;

const hexColor = /^#[0-9a-f]{6}$/i;
export const isHexColor = (value: unknown): value is string => typeof value === 'string' && hexColor.test(value);
/** `#rrggbb` as its three channels. */
export const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
export const toHex = (values: readonly number[]) => '#' + values.map((value) => value.toString(16).padStart(2, '0')).join('');
/** WCAG relative luminance of a color's channels. */
export function channelLuminance(values: readonly number[]): number {
  const [red, green, blue] = values.map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return red! * 0.2126 + green! * 0.7152 + blue! * 0.0722;
}
export const luminance = (hex: string) => channelLuminance(channels(hex));
/** WCAG contrast ratio, 1 to 21. */
export function contrast(first: string, second: string): number {
  const one = luminance(first) + 0.05, two = luminance(second) + 0.05;
  return Math.max(one, two) / Math.min(one, two);
}
/** WCAG AA for normal text. */
export const textContrast = 4.5;

/** Whether all of a palette's text reads on `color` (WCAG AA). */
export function readsAs(scheme: BrandScheme, color: string): boolean {
  return textTokens.every((token) => contrast(brandPalettes[scheme][token], color) >= textContrast);
}
/** The palette whose text reads on `color`; none for a color too close to the middle for either. */
export function surfaceScheme(color: string): BrandScheme | undefined {
  return brandSchemes.find((scheme) => readsAs(scheme, color));
}

export interface SurfaceColors {
  readonly backgroundColor?: string | null | undefined;
  readonly surfaceColor?: string | null | undefined;
}
/**
 * The scheme a gym's background and surface colors set, or the color that stops them: one that no text reads on, or
 * a surface that needs the other scheme's text than the background. Neither chosen sets no scheme.
 */
export function brandSurfaces({ backgroundColor, surfaceColor }: SurfaceColors):
  { scheme?: BrandScheme; problem?: 'backgroundColor' | 'surfaceColor' } {
  const chosen = ([['backgroundColor', backgroundColor], ['surfaceColor', surfaceColor]] as const)
    .filter((entry): entry is ['backgroundColor' | 'surfaceColor', string] => isHexColor(entry[1]));
  let scheme: BrandScheme | undefined;
  for (const [field, color] of chosen) {
    const own = surfaceScheme(color);
    if (!own || (scheme && own !== scheme)) return { problem: field };
    scheme = own;
  }
  return scheme ? { scheme } : {};
}

export interface BrandTokens extends SurfaceColors {
  readonly accentColor?: string | null | undefined;
  /** A bundled font's name, or an uploaded one (`uploadedFontPattern`). */
  readonly headingFont?: string | null | undefined;
  readonly bodyFont?: string | null | undefined;
  readonly cornerRadius?: BrandCorner | null | undefined;
}
/**
 * Whether the gym chose any look beyond its logo and primary color. Without one, the member portal and the kiosk
 * keep the app's own look; with one they take the gym's, primary color included.
 */
export function hasBrandTokens(branding: BrandTokens): boolean {
  return !!(branding.accentColor || branding.backgroundColor || branding.surfaceColor
    || branding.headingFont || branding.bodyFont || branding.cornerRadius);
}
