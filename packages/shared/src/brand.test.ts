// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { brandPalettes, brandSurfaces, contrast, hasBrandTokens, surfaceScheme } from './brand.js';
import { gymBrandingInputSchema, gymBrandingSchema, updateGymSettingsRequestSchema } from './contracts/settings.js';

describe('background and card colors', () => {
  it('accepts the app\'s own surfaces in the scheme their text is for', () => {
    for (const scheme of ['light', 'dark'] as const) {
      expect(surfaceScheme(brandPalettes[scheme].background)).toBe(scheme);
      expect(surfaceScheme(brandPalettes[scheme].card)).toBe(scheme);
    }
    expect(contrast('#000000', '#ffffff')).toBe(21);
  });
  it('names the color that stops them: one no text reads on, or a card of the other scheme', () => {
    expect(brandSurfaces({})).toEqual({});
    expect(brandSurfaces({ surfaceColor: '#fafafa' })).toEqual({ scheme: 'light' });
    expect(brandSurfaces({ backgroundColor: '#101010', surfaceColor: '#1a1a1a' })).toEqual({ scheme: 'dark' });
    expect(brandSurfaces({ backgroundColor: '#808080' })).toEqual({ problem: 'backgroundColor' });
    expect(brandSurfaces({ surfaceColor: '#c0c0c0' })).toEqual({ problem: 'surfaceColor' });
    expect(brandSurfaces({ backgroundColor: '#101010', surfaceColor: '#ffffff' })).toEqual({ problem: 'surfaceColor' });
  });
  it('refuses a low-contrast save, naming the field, while a stored one still reads', () => {
    for (const [branding, field] of [[{ backgroundColor: '#777777' }, 'backgroundColor'], [{ backgroundColor: '#ffffff', surfaceColor: '#222222' }, 'surfaceColor']] as const) {
      const parsed = updateGymSettingsRequestSchema.safeParse({ revision: 1, branding });
      expect(parsed.error?.issues.map((issue) => issue.path.join('.'))).toEqual(['branding.' + field]);
      expect(gymBrandingSchema.safeParse(branding).success).toBe(true);
    }
  });
  it('takes only listed fonts, corners and schemes, and hex colors', () => {
    expect(gymBrandingInputSchema.safeParse({ accentColor: '#808080', headingFont: 'lora', cornerRadius: 'square', displayScheme: 'dark' }).success).toBe(true);
    for (const bad of [{ accentColor: 'red' }, { headingFont: 'comic' }, { bodyFont: "x'}" }, { cornerRadius: 'round' }, { displayScheme: 'auto' }])
      expect(gymBrandingInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it('counts any token beyond the logo and primary color', () => {
    expect(hasBrandTokens({})).toBe(false);
    expect(hasBrandTokens({ accentColor: null, cornerRadius: null })).toBe(false);
    for (const token of [{ accentColor: '#000000' }, { backgroundColor: '#000000' }, { surfaceColor: '#000000' },
      { headingFont: 'inter' as const }, { bodyFont: 'lora' as const }, { cornerRadius: 'large' as const }])
      expect(hasBrandTokens(token)).toBe(true);
  });
});
