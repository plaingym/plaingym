// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { RoutePermission } from '../permissions.js';
import type { EndpointContract } from './definition.js';
import { idSchema, revisionSchema } from './common.js';

/** Request and response shapes of the website's customization API (`/api/website`), shared by the server and the admin. */
export const maxWebsitePhotos = 8;
export const websitePhotoTypes = ['image/png', 'image/jpeg', 'image/webp'] as const;
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const optionalText = (max: number) => z.string().trim().max(max).nullable();
const manage = { kind: 'staff', capability: 'settings.manage' } as const satisfies RoutePermission;

/** What the admin reads: the website's text, colors and photo list, and whether the gym has a logo. */
export const websiteSettingsSchema = z.strictObject({
  revision: revisionSchema, tagline: z.string().nullable(), about: z.string().nullable(), phone: z.string().nullable(),
  email: z.string().nullable(), accentColor: z.string().nullable(), primaryColor: z.string().nullable(),
  logo: z.boolean(), logoVersion: z.string().regex(/^[0-9a-f]{12}$/).nullable(), photos: z.array(z.strictObject({ id: idSchema, alt: z.string() })),
});
export type WebsiteSettings = z.infer<typeof websiteSettingsSchema>;
export const websiteSettingsResponseSchema = z.strictObject({ data: websiteSettingsSchema });

/** Text, colors and the photo list. Legacy accent input is optional and ignored. Photos are added by upload; this reorders them, edits their text and removes any left out. */
export const updateWebsiteRequestSchema = z.strictObject({
  revision: revisionSchema, tagline: optionalText(160), about: optionalText(5000), phone: optionalText(40),
  email: z.email().max(254).nullable(), accentColor: z.unknown().optional(), primaryColor: color.nullable(),
  photos: z.array(z.strictObject({ id: idSchema, alt: z.string().trim().max(200) })).max(maxWebsitePhotos)
    .refine((photos) => new Set(photos.map((photo) => photo.id)).size === photos.length, 'List each photo once'),
});
export type UpdateWebsiteRequest = z.infer<typeof updateWebsiteRequestSchema>;
/** Base64 image bytes, at most 512 KiB once decoded (the same limit as staff and member photos). */
const imageUpload = { revision: revisionSchema, contentType: z.enum(websitePhotoTypes), base64: z.string().min(1).max(700_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) };
export const uploadWebsitePhotoRequestSchema = z.strictObject({ ...imageUpload, alt: z.string().trim().max(200) });
export const uploadWebsiteLogoRequestSchema = z.strictObject(imageUpload);
export const removeWebsiteLogoRequestSchema = z.strictObject({ revision: revisionSchema });

/** A design's stylesheet loads after the default theme (`extend`) or replaces it, keeping a small base reset (`replace`). */
export const websiteDesignModes = ['extend', 'replace'] as const;
export type WebsiteDesignMode = (typeof websiteDesignModes)[number];
export const websiteDesignStatuses = ['draft', 'published', 'previous'] as const;
/** The stylesheet, at most this many bytes of UTF-8. */
export const maxWebsiteDesignCssBytes = 200 * 1024;
/** Each asset, and all of a design's assets together. */
export const maxWebsiteDesignAssetBytes = 2 * 1024 * 1024;
export const maxWebsiteDesignAssetsBytes = 5 * 1024 * 1024;
export const maxWebsiteDesignAssets = 40;
/** An asset's type follows its file name's extension; the server checks the bytes match it. */
export const websiteDesignAssetTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', woff2: 'font/woff2' } as const;
/** The name a stylesheet's `url()` uses for an asset: letters, digits, dots, dashes and underscores, ending in a known extension. */
export const websiteDesignAssetNameSchema = z.string().max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\.(png|jpg|jpeg|webp|woff2)$/i);
export const websiteDesignAssetSchema = z.strictObject({
  name: z.string(), contentType: z.string(), bytes: z.number().int().nonnegative(),
  /** The content-hashed file the served stylesheet names (`assets/<file>`). */
  file: z.string(),
});
/** The parts of every page a design's own HTML can replace: the header's brand, the footer's contact block and the home page's hero. */
export const websitePartialNames = ['header', 'footer', 'hero'] as const;
export type WebsitePartialName = (typeof websitePartialNames)[number];
/** A partial's and an extra page's HTML, at most this many bytes of UTF-8. */
export const maxWebsitePartialBytes = 16 * 1024;
export const maxWebsitePageBytes = 32 * 1024;
/** Extra pages a design can hold, each at `/p/<slug>` with an entry in the navigation. */
export const maxWebsitePages = 10;
/** An extra page's address: lowercase letters and digits in words joined by dashes, such as `kids-program`. */
export const websitePageSlugSchema = z.string().min(1).max(40).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
/** The page's name in the navigation and its heading. */
export const websitePageTitleSchema = z.string().trim().min(1).max(40);
export const websiteDesignPartialSchema = z.strictObject({ name: z.enum(websitePartialNames), bytes: z.number().int().nonnegative() });
/** A stored page's place in the design's stored list, which also holds pages this release can't read. */
const storedPagePlace = z.number().int().nonnegative();
export const websiteDesignPageSchema = z.strictObject({ place: storedPagePlace, slug: z.string(), title: z.string(), bytes: z.number().int().nonnegative() });
/** Why the stylesheet check refuses a stylesheet: it doesn't parse, is too large, imports one, names a file that isn't an asset, uses a script hook, writes an escape, closes a style element, or names the app's own cascade layer. */
export const websiteDesignCssRefusals = ['parse', 'too_large', 'import', 'url', 'script', 'escape', 'style_end', 'layer'] as const;
export type WebsiteDesignCssRefusal = (typeof websiteDesignCssRefusals)[number];
export const websiteDesignSchema = z.strictObject({
  id: idSchema, status: z.enum(websiteDesignStatuses), mode: z.enum(websiteDesignModes), revision: revisionSchema,
  /** The stylesheet's size in bytes, or null while the design has none. */
  cssBytes: z.number().int().nonnegative().nullable(),
  assets: z.array(websiteDesignAssetSchema), publishedAt: z.string().nullable(),
  /** The design's HTML partials and extra pages, in navigation order; their HTML stays on the server. */
  partials: z.array(websiteDesignPartialSchema), pages: z.array(websiteDesignPageSchema),
  /**
   * The stored pages this release can't read (written by a newer release); they count toward the page limit and can only
   * be removed. `slug` is its first 200 characters, or null for an entry without one. Absent when there are none.
   */
  unreadablePages: z.array(z.strictObject({ place: storedPagePlace, slug: z.string().nullable() })).optional(),
  /** Why today's stylesheet check refuses the stored stylesheet, which the website then can't serve; absent when it passes or there is none. */
  cssRefusal: z.strictObject({ reason: z.enum(websiteDesignCssRefusals), line: z.number().int().positive().optional() }).optional(),
});
export type WebsiteDesign = z.infer<typeof websiteDesignSchema>;
/**
 * Something in the draft's stylesheet worth checking before it is published; never a reason to refuse it. `selector`:
 * a class or ID the website's pages don't promise (no hook in the structure contract). `contrast`: a rule whose own
 * text and background colors are under WCAG AA (`minimum`).
 */
export const websiteDesignWarningSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('selector'), name: z.string(), line: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('contrast'), selector: z.string(), ratio: z.number(), minimum: z.number(), line: z.number().int().positive() }),
]);
export type WebsiteDesignWarning = z.infer<typeof websiteDesignWarningSchema>;
export const maxWebsiteDesignWarnings = 50;
/** The gym's draft, the design its website serves, and the one a roll back restores; each may be absent. */
export const websiteDesignStateSchema = z.strictObject({
  draft: websiteDesignSchema.nullable(), published: websiteDesignSchema.nullable(), previous: websiteDesignSchema.nullable(),
  /** About the draft's stylesheet; absent when there is nothing to say. */
  warnings: z.array(websiteDesignWarningSchema).max(maxWebsiteDesignWarnings).optional(),
});
export type WebsiteDesignState = z.infer<typeof websiteDesignStateSchema>;
export const websiteDesignResponseSchema = z.strictObject({ data: websiteDesignStateSchema });
/** The draft's revision, or null to start a draft (from the published design, when there is one). */
const draftRevision = { revision: revisionSchema.nullable() };
/** Sets the draft's mode and, when `css` is given, its stylesheet (an empty one removes it). */
export const saveWebsiteDesignRequestSchema = z.strictObject({
  ...draftRevision, mode: z.enum(websiteDesignModes), css: z.string().max(maxWebsiteDesignCssBytes).optional(),
});
export type SaveWebsiteDesignRequest = z.infer<typeof saveWebsiteDesignRequestSchema>;
/** Adds an asset to the draft, or replaces the one with the same name. */
export const uploadWebsiteDesignAssetRequestSchema = z.strictObject({
  ...draftRevision, name: websiteDesignAssetNameSchema,
  base64: z.string().min(1).max(Math.ceil(maxWebsiteDesignAssetBytes / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export const removeWebsiteDesignAssetRequestSchema = z.strictObject({ revision: revisionSchema, name: websiteDesignAssetNameSchema });
/** Sets one partial's HTML in the draft; an empty one removes it, so the page shows the app's own part again. */
export const saveWebsiteDesignPartialRequestSchema = z.strictObject({
  ...draftRevision, name: z.enum(websitePartialNames), html: z.string().max(maxWebsitePartialBytes),
});
export type SaveWebsiteDesignPartialRequest = z.infer<typeof saveWebsiteDesignPartialRequestSchema>;
/**
 * Adds an extra page to the draft, or changes the one with this slug: its title, and its HTML when given (a new page
 * needs it). A new page goes last in the navigation.
 */
export const saveWebsiteDesignPageRequestSchema = z.strictObject({
  ...draftRevision, slug: websitePageSlugSchema, title: websitePageTitleSchema, html: z.string().min(1).max(maxWebsitePageBytes).optional(),
});
export type SaveWebsiteDesignPageRequest = z.infer<typeof saveWebsiteDesignPageRequestSchema>;
/**
 * One stored page, by its place in the stored list and its slug as `pages` or `unreadablePages` gives them: also one a
 * newer release wrote that this release's slug rule wouldn't accept, or one without a slug (null). Only that entry goes.
 */
export const removeWebsiteDesignPageRequestSchema = z.strictObject({
  revision: revisionSchema, place: storedPagePlace, slug: z.string().min(1).max(200).nullable(),
});
/** Moves an extra page one place up or down the navigation; the draft changes, nothing else about the page does. */
export const moveWebsiteDesignPageRequestSchema = z.strictObject({ ...draftRevision, slug: websitePageSlugSchema, direction: z.enum(['up', 'down']) });
export const websiteDesignRevisionRequestSchema = z.strictObject({ revision: revisionSchema });
/** Roll back and reset name the published design they act on (its ID), so a repeated click changes nothing twice. */
export const websiteDesignPublishedRequestSchema = z.strictObject({ publishedId: idSchema.nullable() });
const designResponse = websiteDesignResponseSchema;

/** The customization endpoints. The pages, `theme.css`, the photo routes and the sitemap are public and have no contract. */
export const websiteContracts = {
  get: { method: 'get', path: '/api/website', permission: manage, response: websiteSettingsResponseSchema },
  update: { method: 'put', path: '/api/website', permission: manage, body: updateWebsiteRequestSchema, response: websiteSettingsResponseSchema },
  uploadPhoto: { method: 'post', path: '/api/website/photos', permission: manage, body: uploadWebsitePhotoRequestSchema, response: websiteSettingsResponseSchema },
  uploadLogo: { method: 'post', path: '/api/website/logo', permission: manage, body: uploadWebsiteLogoRequestSchema, response: websiteSettingsResponseSchema },
  removeLogo: { method: 'delete', path: '/api/website/logo', permission: manage, body: removeWebsiteLogoRequestSchema, response: websiteSettingsResponseSchema },
  // The design's draft preview (`/api/website/design/preview`, its stylesheet and assets) is HTML and files, with no contract.
  design: { method: 'get', path: '/api/website/design', permission: manage, response: designResponse },
  saveDesign: { method: 'put', path: '/api/website/design', permission: manage, body: saveWebsiteDesignRequestSchema, response: designResponse },
  discardDesign: { method: 'delete', path: '/api/website/design', permission: manage, body: websiteDesignRevisionRequestSchema, response: designResponse },
  uploadDesignAsset: { method: 'post', path: '/api/website/design/assets', permission: manage, body: uploadWebsiteDesignAssetRequestSchema, response: designResponse },
  removeDesignAsset: { method: 'delete', path: '/api/website/design/assets', permission: manage, body: removeWebsiteDesignAssetRequestSchema, response: designResponse },
  saveDesignPartial: { method: 'put', path: '/api/website/design/partials', permission: manage, body: saveWebsiteDesignPartialRequestSchema, response: designResponse },
  saveDesignPage: { method: 'put', path: '/api/website/design/pages', permission: manage, body: saveWebsiteDesignPageRequestSchema, response: designResponse },
  removeDesignPage: { method: 'delete', path: '/api/website/design/pages', permission: manage, body: removeWebsiteDesignPageRequestSchema, response: designResponse },
  moveDesignPage: { method: 'post', path: '/api/website/design/pages/move', permission: manage, body: moveWebsiteDesignPageRequestSchema, response: designResponse },
  publishDesign: { method: 'post', path: '/api/website/design/publish', permission: manage, body: websiteDesignRevisionRequestSchema, response: designResponse },
  rollbackDesign: { method: 'post', path: '/api/website/design/rollback', permission: manage, body: websiteDesignPublishedRequestSchema, response: designResponse },
  resetDesign: { method: 'post', path: '/api/website/design/reset', permission: manage, body: websiteDesignPublishedRequestSchema, response: designResponse },
} as const satisfies Record<string, EndpointContract>;
