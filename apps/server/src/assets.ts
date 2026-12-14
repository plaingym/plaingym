// SPDX-License-Identifier: AGPL-3.0-only
// src/ and dist/ each have an adjacent assets/ directory.
export const regularFontUrl = new URL('./assets/fonts/NotoSans-Regular.ttf', import.meta.url);
export const demoWebsitePhotoUrl = new URL('./assets/demo/website-photo.jpg', import.meta.url);
export const demoWebsiteLogoUrl = new URL('./assets/demo/website-logo.png', import.meta.url);
export const demoDisplayPosterUrl = new URL('./assets/demo/display-poster.png', import.meta.url);
/** The Latin letters of one of the bundled brand fonts (`brandFonts` in `@plaingym/shared/brand`). */
export const brandFontUrl = (font: string) => new URL(`./assets/brand-fonts/${font}-latin.woff2`, import.meta.url);
/** The demo members' avatar illustrations, one WebP file each. */
export const demoAvatarsUrl = new URL('./assets/demo/avatars/', import.meta.url);
