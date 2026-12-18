// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { currencySchema, idSchema } from './common.js';
import { storedLanguageSchema, storedRegionSchema } from './language.js';
import { storedTimezoneSchema } from './settings.js';
import { staffRoleNameSchema } from './staff.js';
import type { EndpointContract } from './definition.js';
import { brandSchemes } from '../brand.js';

/** Host-resolved public gym details and only the current login's access. */
export const shellSessionSchema = z.strictObject({
  userId: idSchema,
  /** This login's staff profile in the current gym; presentation data, never authorization. */
  staffProfileId: idSchema.nullable().optional(),
  /**
   * The name this gym knows the login by (staff profile, else the linked member), else the login's own name, or its
   * address in `multi` mode (another gym may have set the name). Null without a request session; clients show a generic label.
   */
  displayName: z.string().min(1).nullable(),
  /** The address this login signs in with, so a saved return-to can be used only by the person it was saved for. Absent without a request session. */
  email: z.string().min(1).optional(),
  roles: z.array(staffRoleNameSchema).readonly(),
  member: z.boolean(),
});
export const shellBootstrapSchema = z.strictObject({
  gym: z.strictObject({ id: idSchema, name: z.string().min(1), timezone: storedTimezoneSchema, currency: currencySchema, enabledModules: z.array(z.string().min(1)).readonly(),
    /** The gym's two-letter country code, when set: phone fields preselect its calling code. */
    country: z.string().regex(/^[A-Z]{2}$/).optional(),
    /** Whether the gym's check-in leaderboard is on, so the portal offers members its hide switch. Absent reads as off. */
    leaderboardEnabled: z.boolean().optional(),
    /** The gym's language, which the kiosk shows. Absent reads as English. */
    language: storedLanguageSchema.optional(),
    /** The gym's country for date, number and money formats. Absent keeps the English formats. */
    region: storedRegionSchema.optional(),
    /** Whether visitors and members may choose their own language (the switcher). Absent reads as on. */
    languageSwitcher: z.boolean().optional(),
    /**
     * Present when the gym chose brand tokens beyond its logo and primary color, which the portal and kiosk then take:
     * `version` changes with the gym's settings, and `scheme` says its colors fix them light or dark.
     */
    brand: z.strictObject({ version: z.int().nonnegative(), scheme: z.enum(brandSchemes).optional() }).optional() }),
  /**
   * The language this request resolved: the switcher's choice (`?lang=` on this request, else the `lang` cookie) while
   * the gym allows it, else the signed-in person's own, else the gym's. Absent reads as English.
   */
  language: storedLanguageSchema.optional(),
  session: shellSessionSchema.nullable(),
  // `google` is present when Google sign-in is available on this install; absent means it isn't.
  login: z.strictObject({ password: z.boolean(), magicLink: z.boolean(), google: z.boolean().optional() }),
  /**
   * True on a local test install (`LOCAL_TEST_MODE=true`), for trying the app on the owner's network: every admin, portal
   * and kiosk screen says so, and the server refuses live Stripe keys and keeps the go-live switches off. Absent reads as off.
   */
  testInstall: z.boolean().optional(),
});
export const shellBootstrapResponseSchema = z.strictObject({ data: shellBootstrapSchema });
export const shellContracts = {
  bootstrap: { method: 'get', path: '/api/auth/bootstrap', permission: { kind: 'public' }, response: shellBootstrapResponseSchema },
} as const satisfies Record<string, EndpointContract>;
export type ShellBootstrap = z.infer<typeof shellBootstrapSchema>;
export type ShellSession = z.infer<typeof shellSessionSchema>;
