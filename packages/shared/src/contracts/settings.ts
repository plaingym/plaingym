// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { idSchema, currencySchema, instantSchema, revisionSchema } from './common.js';
import { languageSchema, regionSchema, storedLanguageSchema, storedRegionSchema } from './language.js';
import type { RoutePermission } from '../permissions.js';
import { phoneCountries } from '../phone-countries.js';
import { brandCorners, brandFonts, brandSchemes, brandSurfaces, uploadedFontPattern } from '../brand.js';
import { readableZone, timeZoneId } from '../time.js';

const manage = { kind: 'staff', capability: 'settings.manage' } as const satisfies RoutePermission;
const goLive = { kind: 'staff', capability: 'go_live.manage' } as const satisfies RoutePermission;
const name = z.string().trim().min(1);
const knownZone = (value: string) => {
  try { new Intl.DateTimeFormat('en', { timeZone: readableZone(value) }); return true; }
  catch { return false; }
};
/**
 * A zone `Intl` knows, or an old three-letter name `readableZone` reads. Stored zones, which may predate the new-value
 * rule, are read with this schema.
 */
export const storedTimezoneSchema = z.string().min(1).refine(knownZone, 'Use a supported IANA timezone');
const timezoneMessage = 'Use UTC or a region such as America/Vancouver';
/** `Etc/GMT+5` is UTC−5: the sign is inverted, and a region form exists for every offset. */
const fixedOffsetZone = /^Etc\/GMT[+-]\d+$/i;
/**
 * The rule for a new timezone in setup, settings and the `gyms create` CLI: after trimming surrounding spaces (a pasted
 * ` America/Vancouver` is the same zone everywhere), `UTC` or a region form such as
 * `America/Vancouver` that `Intl` knows, stored in its canonical case (`america/vancouver` becomes
 * `America/Vancouver`). Links are kept as given rather than resolved: `Intl` resolves current names to retired
 * ones (`Asia/Kolkata` to `Asia/Calcutta`, `Europe/Kyiv` to `Europe/Kiev`). `Etc/GMT±N` is refused. A gym's already
 * stored zone (for example `CET`) is read with `storedTimezoneSchema` and is never rewritten by this rule.
 */
export const gymTimezoneSchema = z.string().trim().regex(/^(utc|[a-z_]+(?:\/[a-z0-9_+-]+)+)$/i, timezoneMessage)
  .refine(knownZone, timezoneMessage).refine((zone) => !fixedOffsetZone.test(zone), timezoneMessage)
  .transform((zone, context) => {
    try { return timeZoneId(zone); }
    catch { context.addIssue({ code: 'custom', message: timezoneMessage }); return z.NEVER; }
  });
export const gymAddressSchema = z.strictObject({
  line1: z.string().optional(), line2: z.string().optional(), city: z.string().optional(),
  region: z.string().optional(), postalCode: z.string().optional(),
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
});
const supportedCountries = phoneCountries.map(([country]) => country) as [string, ...string[]];
/**
 * A new or changed country must be a region the phone library supports (`GB`, not `UK`); a stored address is read
 * with `gymAddressSchema`, which accepts any two capital letters, so a gym already holding `UK` still loads.
 */
export const gymAddressInputSchema = gymAddressSchema.extend({
  country: z.enum(supportedCountries).optional(),
});
const brandColor = z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional();
/** A bundled font's name, or one of the gym's uploaded fonts. */
const brandFont = z.union([z.enum(brandFonts), z.string().regex(uploadedFontPattern)]).nullable().optional();
/** The brand's own copy of an uploaded font: its ID (as in `upload:<id>`), the uploaded file's name and its upload key. */
export const uploadedBrandFontSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{32}$/), name: z.string().min(1).max(100), key: z.string().min(1),
});
export type UploadedBrandFont = z.infer<typeof uploadedBrandFontSchema>;
export const gymBrandingSchema = z.strictObject({
  logoKey: z.string().min(1).nullable().optional(), primaryColor: brandColor,
  /** Headings and highlights on the public pages, the displays, the member portal and the kiosk. */
  accentColor: brandColor,
  /** Page and card colors. Together they set whether those screens are light or dark, whatever the device prefers. */
  backgroundColor: brandColor, surfaceColor: brandColor,
  headingFont: brandFont, bodyFont: brandFont,
  /** The files behind the chosen uploaded fonts. A settings save sets them; a request's own value is ignored. */
  uploadedFonts: z.array(uploadedBrandFontSchema).max(2).optional(),
  cornerRadius: z.enum(brandCorners).nullable().optional(),
  /** The gym's displays and timer screens; unset follows the background color, else the device. */
  displayScheme: z.enum(brandSchemes).nullable().optional(),
  /** Set and removed by the display background routes; a settings save keeps the stored one. */
  displayBackgroundKey: z.string().min(1).nullable().optional(),
});
/** A new branding: its background and surface colors must be ones text reads on (WCAG AA), in one scheme. */
export const gymBrandingInputSchema = gymBrandingSchema.superRefine((value, context) => {
  const { problem } = brandSurfaces(value);
  if (problem) context.addIssue({ code: 'custom', path: [problem], message: 'Choose a color that text can be read on' });
});
export const displayBackgroundTypes = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const maxDisplayBackgroundBytes = 2_000_000;
export const uploadDisplayBackgroundRequestSchema = z.strictObject({
  revision: revisionSchema, contentType: z.enum(displayBackgroundTypes),
  base64: z.string().min(1).max(Math.ceil(maxDisplayBackgroundBytes / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export const removeDisplayBackgroundRequestSchema = z.strictObject({ revision: revisionSchema });
export const bookingRulesSchema = z.strictObject({
  bookingWindowDays: z.int32().nonnegative(), cancellationCutoffMinutes: z.int32().nonnegative(),
});
/** Retry days are counted from the first failure; an empty list disables automatic retries. */
export const billingRulesSchema = z.strictObject({
  retryDays: z.array(z.int32().min(1).max(28)).max(4).refine(
    (days) => days.every((day, index) => index === 0 || day > days[index - 1]!),
    'Use strictly increasing retry days',
  ).describe('Up to four strictly increasing whole days from 1 to 28 after the first failure. Empty means no automatic retries.'),
});
/** The public drop-in page shows this charge type's current price; null (or an archived charge type) shows none. */
export const dropInSettingsSchema = z.strictObject({
  dropInChargeTypeId: idSchema.nullable().describe('One of the gym\'s own charge types, or null for no listed drop-in fee.'),
});
export const goLiveSwitchesSchema = z.strictObject({ billingEnabled: z.boolean(), memberEmailsEnabled: z.boolean(), memberSmsEnabled: z.boolean() });
export const smsDailyCapSchema = z.int().min(1).max(100_000);
export const updateSmsDailyCapRequestSchema = z.strictObject({ revision: revisionSchema, smsDailyCap: smsDailyCapSchema });
export const updateBankDebitsRequestSchema = z.strictObject({ revision: revisionSchema, bankDebitsEnabled: z.boolean() });
/** An allowlist projection: credentials, PIN/QR keys, and opaque settings never leave the service. */
export const gymSettingsSchema = z.strictObject({
  id: idSchema, name, slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), timezone: storedTimezoneSchema,
  address: gymAddressSchema, branding: gymBrandingSchema,
  websiteEnabled: z.boolean(), existingSiteUrl: z.url({ protocol: /^https?$/ }).nullable(),
  currency: currencySchema, ...bookingRulesSchema.shape, ...billingRulesSchema.shape, ...dropInSettingsSchema.shape,
  ...goLiveSwitchesSchema.shape, bankDebitsEnabled: z.boolean(), smsDailyCap: smsDailyCapSchema,
  /** The gym's language; reads that don't select it leave it out. */
  language: storedLanguageSchema.optional(),
  /** The gym's country for date, number and money formats; null keeps the English formats. Left out by reads that don't select it. */
  region: storedRegionSchema.nullable().optional(),
  /** Whether visitors and members may choose another language; reads that don't select it leave it out. */
  languageSwitcher: z.boolean().optional(),
  revision: revisionSchema, createdAt: instantSchema, updatedAt: instantSchema,
});
/** A change names the new timezone under the shared rule; leave `timezone` out to keep a stored zone as it is. */
export const updateGymSettingsRequestSchema = gymSettingsSchema.pick({
  name: true, address: true, branding: true, websiteEnabled: true, existingSiteUrl: true,
}).partial().extend({ timezone: gymTimezoneSchema.optional(), address: gymAddressInputSchema.optional(),
  branding: gymBrandingInputSchema.optional(), revision: revisionSchema })
  .refine((value) => Object.keys(value).length > 1, 'Supply at least one change');
export const updateBookingRulesRequestSchema = bookingRulesSchema.partial().extend({ revision: revisionSchema })
  .refine((value) => Object.keys(value).length > 1, 'Supply at least one change');
export const updateBillingRulesRequestSchema = billingRulesSchema.extend({ revision: revisionSchema });
/** The service refuses a charge type the gym doesn't have (404) or has archived (409). */
export const updateDropInSettingsRequestSchema = dropInSettingsSchema.extend({ revision: revisionSchema });
/** The service returns conflict if any billing record already references the currency. */
export const updateGymCurrencyRequestSchema = z.strictObject({ revision: revisionSchema, currency: currencySchema });
/**
 * The gym's language and region panel, saved together: a listed language, a listed country (null keeps the English
 * formats), the billing currency (refused as `updateGymCurrencyRequestSchema`'s once billing records exist) and whether
 * visitors and members may choose another language.
 */
export const updateLanguageSettingsRequestSchema = z.strictObject({
  revision: revisionSchema, language: languageSchema, region: regionSchema.nullable(), currency: currencySchema, languageSwitcher: z.boolean(),
});
/** A confirmation binds the reviewed dates to the membership revisions the owner saw. */
export const goLivePastDueDateSchema = z.strictObject({ id: idSchema, revision: revisionSchema, nextDueOn: z.iso.date() });
/**
 * A local test install (`LOCAL_TEST_MODE=true`) refuses to turn any switch on: a 409 whose details name each refused
 * switch with `test_install`. Its checklist then leads with the `test_install` item, which says why.
 */
export const updateGoLiveRequestSchema = goLiveSwitchesSchema.partial().extend({
  revision: revisionSchema, confirmedPastDueDates: z.array(goLivePastDueDateSchema).optional(),
}).refine((value) => value.billingEnabled !== undefined || value.memberEmailsEnabled !== undefined || value.memberSmsEnabled !== undefined, 'Supply at least one change');
export const goLiveChecklistItemSchema = z.strictObject({
  id: z.enum(['test_install', 'gym_details', 'members_imported', 'schedule_ready', 'stripe_ready', 'cards_collected', 'waivers_signed', 'online_joining', 'public_contact', 'smtp_ready', 'sms_ready', 'backup_ready', 'webhook_ready', 'reconciliation_complete', 'past_due_dates']),
  status: z.enum(['ready', 'needs_attention', 'not_applicable']), message: z.string(),
  modeChanged: z.boolean().optional(),
});
export const goLiveChecklistResponseSchema = z.strictObject({ data: z.strictObject({
  revision: revisionSchema, ...goLiveSwitchesSchema.shape, items: z.array(goLiveChecklistItemSchema),
  pastDueMemberships: z.array(goLivePastDueDateSchema.extend({ memberId: idSchema, memberName: z.string(), planName: z.string() })).optional(),
  restoreReconciliation: z.strictObject({
    restoreId: idSchema, snapshotAt: instantSchema.nullable(), checkedAt: instantSchema.nullable(),
    inspected: z.int32().nonnegative().nullable(), unresolved: z.int32().nonnegative().nullable(),
    stripeConfigured: z.boolean().nullable().optional(),
    stripeMode: z.enum(['test', 'live']).nullable().optional(),
  }).nullable().optional(),
}) });
export const rerunGoLiveReconciliationRequestSchema = z.strictObject({ revision: revisionSchema, restoreId: idSchema });
export const gymSettingsResponseSchema = z.strictObject({ data: gymSettingsSchema });
export const deleteGymRequestSchema = z.strictObject({ revision: revisionSchema, confirmation: z.literal('DELETE') });
export const deleteGymResponseSchema = z.strictObject({ data: z.strictObject({ deleted: z.literal(true) }) });
/** The display background image of the gym's brand, uploaded and removed under the gym revision. */
export const brandingContracts = {
  uploadDisplayBackground: { method: 'post', path: '/api/settings/display-background', permission: manage,
    body: uploadDisplayBackgroundRequestSchema, response: gymSettingsResponseSchema },
  removeDisplayBackground: { method: 'delete', path: '/api/settings/display-background', permission: manage,
    body: removeDisplayBackgroundRequestSchema, response: gymSettingsResponseSchema },
} as const satisfies Record<string, EndpointContract>;
export const settingsContracts = {
  updateSmsDailyCap: { method: 'patch', path: '/api/settings/integrations/sms/cap', permission: { kind: 'staff', capability: 'integrations.manage' },
    body: updateSmsDailyCapRequestSchema, response: gymSettingsResponseSchema },
  deleteGym: { method: 'delete', path: '/api/settings/gym', permission: { kind: 'staff', capability: 'ownership.transfer' },
    body: deleteGymRequestSchema, response: deleteGymResponseSchema },
  get: { method: 'get', path: '/api/settings', permission: manage, response: gymSettingsResponseSchema },
  updateGeneral: { method: 'patch', path: '/api/settings', permission: manage,
    body: updateGymSettingsRequestSchema, response: gymSettingsResponseSchema },
  updateBookingRules: { method: 'patch', path: '/api/settings/booking', permission: manage,
    body: updateBookingRulesRequestSchema, response: gymSettingsResponseSchema },
  updateBillingRules: { method: 'patch', path: '/api/settings/billing', permission: manage,
    body: updateBillingRulesRequestSchema, response: gymSettingsResponseSchema },
  updateCurrency: { method: 'patch', path: '/api/settings/currency', permission: manage,
    body: updateGymCurrencyRequestSchema, response: gymSettingsResponseSchema },
  updateLanguage: { method: 'patch', path: '/api/settings/language', permission: manage,
    body: updateLanguageSettingsRequestSchema, response: gymSettingsResponseSchema },
  updateDropIn: { method: 'patch', path: '/api/settings/drop-in', permission: manage,
    body: updateDropInSettingsRequestSchema, response: gymSettingsResponseSchema },
  updateGoLive: { method: 'patch', path: '/api/settings/go-live', permission: goLive,
    body: updateGoLiveRequestSchema, response: goLiveChecklistResponseSchema },
  goLiveChecklist: { method: 'get', path: '/api/settings/go-live', permission: goLive,
    response: goLiveChecklistResponseSchema },
  rerunGoLiveReconciliation: { method: 'post', path: '/api/settings/go-live/reconciliation', permission: goLive,
    body: rerunGoLiveReconciliationRequestSchema, response: goLiveChecklistResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type GymSettings = z.infer<typeof gymSettingsSchema>;
export type GymAddress = z.infer<typeof gymAddressSchema>;
export type GymBranding = z.infer<typeof gymBrandingSchema>;
export type BookingRules = z.infer<typeof bookingRulesSchema>;
export type BillingRules = z.infer<typeof billingRulesSchema>;
export type GoLiveSwitches = z.infer<typeof goLiveSwitchesSchema>;
export type UpdateGymSettingsRequest = z.infer<typeof updateGymSettingsRequestSchema>;
export type UpdateBookingRulesRequest = z.infer<typeof updateBookingRulesRequestSchema>;
export type UpdateBillingRulesRequest = z.infer<typeof updateBillingRulesRequestSchema>;
export type UpdateGymCurrencyRequest = z.infer<typeof updateGymCurrencyRequestSchema>;
export type UpdateLanguageSettingsRequest = z.infer<typeof updateLanguageSettingsRequestSchema>;
export type DropInSettings = z.infer<typeof dropInSettingsSchema>;
export type UpdateDropInSettingsRequest = z.infer<typeof updateDropInSettingsRequestSchema>;
export type UpdateGoLiveRequest = z.infer<typeof updateGoLiveRequestSchema>;
export type UpdateSmsDailyCapRequest = z.infer<typeof updateSmsDailyCapRequestSchema>;
export type GoLiveChecklistItem = z.infer<typeof goLiveChecklistItemSchema>;
