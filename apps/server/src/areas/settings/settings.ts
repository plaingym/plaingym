// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { databaseCode, forGym, gyms, chargeTypes, revisionGuard, assertRevised, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { uploadedFontId } from '@plaingym/shared/brand';
import { billingRulesSchema, gymAddressSchema, gymBrandingSchema, gymSettingsSchema, updateGymSettingsRequestSchema, updateBookingRulesRequestSchema, updateBillingRulesRequestSchema, updateGymCurrencyRequestSchema,
  updateDropInSettingsRequestSchema, updateLanguageSettingsRequestSchema, type UpdateGymSettingsRequest, type UpdateBookingRulesRequest,
  type UpdateBillingRulesRequest, type UpdateGymCurrencyRequest, type UpdateDropInSettingsRequest, type UpdateLanguageSettingsRequest,
  type GymBranding, type UploadedBrandFont } from '@plaingym/shared/contracts';
import { registeredBrandFonts, type BrandFonts } from './brand-fonts.js';
import { sandboxSettings } from '../../demo/config.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';
import { assertCurrencyChangeable, currencyRefusal } from './currency-lock.js';
/** Select the public fields at the database boundary; opaque config never reaches a response or audit. */
const projection = {
  id: gyms.id, name: gyms.name, slug: gyms.slug, timezone: gyms.timezone, address: gyms.address, branding: gyms.branding,
  websiteEnabled: gyms.websiteEnabled, existingSiteUrl: gyms.existingSiteUrl, currency: gyms.currency,
  bookingWindowDays: gyms.bookingWindowDays, cancellationCutoffMinutes: gyms.cancellationCutoffMinutes,
  billingEnabled: gyms.billingEnabled, memberEmailsEnabled: gyms.memberEmailsEnabled, memberSmsEnabled: gyms.memberSmsEnabled, smsDailyCap: gyms.smsDailyCap,
  bankDebitsEnabled: gyms.bankDebitsEnabled,
  retryDays: gyms.retryDays, dropInChargeTypeId: gyms.dropInChargeTypeId,
  language: gyms.language, region: gyms.region, languageSwitcher: gyms.languageSwitcher,
  revision: gyms.revision, createdAt: gyms.createdAt, updatedAt: gyms.updatedAt,
};
type Row = { createdAt: Date; updatedAt: Date } & Record<string, unknown>;
// A newer release may store more keys in these. A read ignores them, because the response is strict; a save keeps them.
// A stored address or branding value that doesn't parse reads as unset, so one bad value never fails a read.
const storedAddressSchema = z.object(gymAddressSchema.shape), storedBrandingSchema = z.object(gymBrandingSchema.shape);
/** A stored object without the known keys whose value doesn't parse; unknown keys stay as stored. */
function storedKeys(value: unknown, shape: Record<string, z.ZodType>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries = Object.entries(value).flatMap(([key, item]: [string, unknown]): [string, unknown][] => {
    if (!Object.hasOwn(shape, key)) return [[key, item]];
    const parsed = shape[key]!.safeParse(item);
    return parsed.success ? [[key, parsed.data]] : [];
  });
  return Object.fromEntries(entries);
}
export function storedBranding(value: unknown) { return storedKeys(value, gymBrandingSchema.shape); }
export function storedAddress(value: unknown) { return storedKeys(value, gymAddressSchema.shape); }
const present = (row: Row) => gymSettingsSchema.parse({ ...row, address: storedAddressSchema.parse(storedAddress(row.address)), branding: storedBrandingSchema.parse(storedBranding(row.branding)),
  createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() });
/** The stored value's keys this release doesn't know, under the saved value: the form never saw them. */
function keepNewerKeys(stored: unknown, saved: object, known: object) {
  return { ...Object.fromEntries(Object.entries(stored as object).filter(([key]) => !Object.hasOwn(known, key))), ...saved };
}
/** The uploaded fonts a branding chooses, with the field that names each. */
const chosenUploads = (branding: GymBranding) => (['headingFont', 'bodyFont'] as const).flatMap((field) => {
  const id = uploadedFontId(branding[field]);
  return id ? [{ field, id }] : [];
});
const storedFonts = (stored: Record<string, unknown>) => (stored.uploadedFonts ?? []) as UploadedBrandFont[];
/**
 * A saved branding over the stored one: the display background stays as stored, whatever the request names, and the
 * uploaded fonts' files are the stored or newly `copied` ones the saved fonts choose (in a demo sandbox, all stored
 * copies stay so a visitor can switch back without uploading again).
 */
function savedBranding(stored: unknown, saved: GymBranding, copied: readonly UploadedBrandFont[], keepStored = false) {
  const current = storedBranding(stored), next = { ...saved };
  delete next.displayBackgroundKey;
  delete next.uploadedFonts;
  const available = [...storedFonts(current), ...copied];
  const chosen = chosenUploads(next).map(({ id }) => id);
  // The chosen fonts come first, so the contract's two-entry limit only ever leaves out an unchosen copy.
  const used = [...new Set(keepStored ? [...chosen, ...available.map(({ id }) => id)] : chosen)]
    .flatMap((id) => available.find((font) => font.id === id) ?? []).slice(0, 2);
  return keepNewerKeys(current, { ...next, ...(current.displayBackgroundKey ? { displayBackgroundKey: current.displayBackgroundKey } : {}),
    ...(used.length ? { uploadedFonts: used } : {}) }, gymBrandingSchema.shape);
}
export { projection as gymProjection, present as presentGym };
/** The gym's settings, read inside a caller's gym scope so other reads share its transaction and connection (at READ COMMITTED, not one snapshot). */
export async function readGymSettings(tx: Transaction, gymId: string) {
  const [row] = await tx.select(projection).from(gyms).where(eq(gyms.id, gymId));
  if (!row) throw new AppError('not_found', 'Gym not found');
  return present(row);
}
/**
 * Waits while a settings save holds the gym row (a Stripe key change, for one), then keeps the gym's settings from
 * changing until `tx` ends. A key share lock: other updates of the gym row don't wait for it.
 */
export async function holdGymSettings(tx: Transaction, gymId: string) {
  await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('key share');
}
/** Read within the invoice's first-failure transaction without nesting gym scopes. */
export async function readBillingRules(tx: Transaction, gymId: string) {
  const [row] = await tx.select({ retryDays: gyms.retryDays }).from(gyms).where(eq(gyms.id, gymId));
  if (!row) throw new AppError('not_found', 'Gym not found');
  return billingRulesSchema.parse(row);
}
/**
 * Whether billing is on, with the gym row share-locked until `tx` ends: a settings save that turns billing off either
 * committed before this read or waits for `tx`.
 */
export async function readBillingEnabled(tx: Transaction, gymId: string) {
  const [row] = await tx.select({ billingEnabled: gyms.billingEnabled }).from(gyms).where(eq(gyms.id, gymId)).for('share');
  if (!row) throw new AppError('not_found', 'Gym not found');
  return row.billingEnabled;
}
/** The gym's IANA timezone, read inside the caller's gym scope without nesting scopes. */
export async function readGymTimezone(tx: Transaction, gymId: string) {
  const [row] = await tx.select({ timezone: gyms.timezone }).from(gyms).where(eq(gyms.id, gymId));
  if (!row) throw new AppError('not_found', 'Gym not found');
  return row.timezone;
}
/** Read under a caller's session lock (waitlist promotion) without nesting gym scopes. */
export async function readBookingRules(tx: Transaction, gymId: string) {
  const [row] = await tx.select({ bookingWindowDays: gyms.bookingWindowDays, cancellationCutoffMinutes: gyms.cancellationCutoffMinutes }).from(gyms).where(eq(gyms.id, gymId));
  if (!row) throw new AppError('not_found', 'Gym not found');
  return row;
}
/** Each settings kind saves through its own request schema; the kind also names the audit action. */
const updateSchemas = { general: updateGymSettingsRequestSchema, booking: updateBookingRulesRequestSchema,
  billing: updateBillingRulesRequestSchema, currency: updateGymCurrencyRequestSchema, drop_in: updateDropInSettingsRequestSchema,
  language: updateLanguageSettingsRequestSchema } as const;
export function createSettingsService(options: { scope?: typeof forGym; clock?: Clock; fonts?: BrandFonts } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const brandFonts = () => options.fonts ?? registeredBrandFonts();
  /**
   * Copies the files of newly chosen uploaded fonts, before the save's transaction (no storage call runs inside one).
   * A font the gym doesn't have is refused at its field.
   */
  async function copyFonts(gymId: string, revision: number, branding: GymBranding) {
    const chosen = chosenUploads(branding), copied: UploadedBrandFont[] = [];
    if (!chosen.length) return copied;
    const gym = await scope(gymId, tx => readGymSettings(tx, gymId));
    // A stale save is refused before any file is stored.
    assertRevised(gym.revision === revision ? [gym] : []);
    const kept = gym.branding.uploadedFonts ?? [];
    try {
      for (const { field, id } of chosen) {
        if ([...kept, ...copied].some((font) => font.id === id)) continue;
        const copy = await brandFonts()?.copy(gymId, id);
        if (!copy) throw new AppError('invalid_request', 'Choose one of your uploaded fonts', { ['branding.' + field]: ['unknown_font'] });
        copied.push({ id, ...copy });
      }
    } catch (error) {
      await releaseFonts(gymId, copied);
      throw error;
    }
    return copied;
  }
  const releaseFonts = async (gymId: string, fonts: readonly UploadedBrandFont[]) => {
    if (fonts.length) await brandFonts()?.release(gymId, fonts.map((font) => font.key));
  };
  return {
    async get(gymId: string) {
      return scope(gymId, tx => readGymSettings(tx, gymId));
    },
    async update(context: MutationContext, kind: keyof typeof updateSchemas,
      input: UpdateGymSettingsRequest | UpdateBookingRulesRequest | UpdateBillingRulesRequest | UpdateGymCurrencyRequest | UpdateDropInSettingsRequest
        | UpdateLanguageSettingsRequest) {
      const { revision, ...changes } = updateSchemas[kind].parse(input);
      const copied = 'branding' in changes && changes.branding ? await copyFonts(context.gymId, revision, changes.branding) : [];
      let dropped: UploadedBrandFont[] = [], result: Awaited<ReturnType<typeof readGymSettings>>;
      try {
        result = await scope(context.gymId, async (tx) => {
          const [row] = await tx.select({ ...projection, settings: gyms.settings }).from(gyms).where(eq(gyms.id, context.gymId)).for('update');
          if (!row) throw new AppError('not_found', 'Gym not found');
          const { settings: gymSettings, ...before } = row;
          assertRevised(before.revision === revision ? [before] : []);
          // The language and region panel saves the currency too, under the same lock.
          if ((kind === 'currency' || kind === 'language') && 'currency' in changes && changes.currency !== before.currency) {
            await assertCurrencyChangeable(tx, context.gymId, before.currency);
          }
          if (kind === 'drop_in' && 'dropInChargeTypeId' in changes && changes.dropInChargeTypeId) {
            // Row-level security hides other gyms' charge types, so their IDs are not found; the share lock holds off an archive until commit.
            const [chargeType] = await tx.select({ active: chargeTypes.active }).from(chargeTypes)
              .where(eq(chargeTypes.id, changes.dropInChargeTypeId)).for('share');
            if (!chargeType) throw new AppError('not_found', 'Charge type not found');
            if (!chargeType.active) throw new AppError('conflict', 'Choose an active charge type');
          }
          const guard = revisionGuard(gyms.revision, revision);
          const stored = {
            ...('address' in changes && changes.address ? { address: keepNewerKeys(storedAddress(before.address), changes.address, gymAddressSchema.shape) } : {}),
            ...('branding' in changes && changes.branding
              ? { branding: savedBranding(before.branding, changes.branding, copied, sandboxSettings(gymSettings) !== null) } : {}),
          };
          const after = assertRevised(await tx.update(gyms).set({ ...changes, ...stored, revision: guard.next, updatedAt: clock.now() })
            .where(and(eq(gyms.id, context.gymId), guard.matches)).returning(projection));
          const now = new Set(storedFonts(storedBranding(after.branding)).map((font) => font.key));
          dropped = storedFonts(storedBranding(before.branding)).filter((font) => !now.has(font.key));
          await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
            ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
            action: 'settings.' + kind + '.updated', targetType: 'gym', targetId: context.gymId,
            before: present(before), after: present(after), occurredAt: clock.now() });
          return present(after);
        });
      } catch (error) {
        await releaseFonts(context.gymId, copied);
        // A concurrent billing insert is also protected by the database currency foreign keys.
        if (databaseCode(error) === '23503' && (kind === 'currency' || kind === 'language') && 'currency' in changes)
          throw currencyRefusal();
        throw error;
      }
      await releaseFonts(context.gymId, dropped);
      return result;
    },
    /**
     * Points the gym's display background at an uploaded file (null removes it), under the gym revision. The key the
     * save replaced is returned, so its file can be released once the save committed.
     */
    async setDisplayBackground(context: MutationContext, revision: number, key: string | null) {
      return scope(context.gymId, async (tx) => {
        const [before] = await tx.select(projection).from(gyms).where(eq(gyms.id, context.gymId)).for('update');
        if (!before) throw new AppError('not_found', 'Gym not found');
        assertRevised(before.revision === revision ? [before] : []);
        const stored = storedBranding(before.branding), guard = revisionGuard(gyms.revision, revision), now = clock.now();
        const after = assertRevised(await tx.update(gyms)
          .set({ branding: { ...stored, displayBackgroundKey: key }, revision: guard.next, updatedAt: now })
          .where(and(eq(gyms.id, context.gymId), guard.matches)).returning(projection));
        await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
          ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
          action: 'settings.display_background.updated', targetType: 'gym', targetId: context.gymId,
          before: present(before), after: present(after), occurredAt: now });
        return { settings: present(after), previous: typeof stored.displayBackgroundKey === 'string' ? stored.displayBackgroundKey : null };
      });
    },
  };
}
export function createGymSettingsAccessor(options: Parameters<typeof createSettingsService>[0] = {}): GymSettingsAccessor {
  const scope = options.scope ?? forGym;
  return { async get(gymId) {
    // One read: the settings response leaves out the private lessons switch, so it is read beside the projection.
    const { value, privateLessonsEnabled } = await scope(gymId, async tx => {
      const [row] = await tx.select({ ...projection, privateLessonsEnabled: gyms.privateLessonsEnabled }).from(gyms).where(eq(gyms.id, gymId));
      if (!row) throw new AppError('not_found', 'Gym not found');
      const { privateLessonsEnabled, ...rest } = row;
      return { value: present(rest), privateLessonsEnabled };
    });
    return { gymId: value.id, timezone: value.timezone, currency: value.currency,
      memberSmsEnabled: value.memberSmsEnabled, smsDailyCap: value.smsDailyCap, country: value.address.country ?? null,
      billingEnabled: value.billingEnabled, memberEmailsEnabled: value.memberEmailsEnabled, websiteEnabled: value.websiteEnabled,
      bookingWindowDays: value.bookingWindowDays, cancellationCutoffMinutes: value.cancellationCutoffMinutes,
      privateLessonsEnabled, revision: value.revision };
  } };
}
export const gymSettingsAccessor = createGymSettingsAccessor();
/**
 * Settings fields that import previews depend on. The country is read as every settings read does, a stored value that
 * doesn't parse counting as none; a bad address or branding never fails the read.
 */
export async function readPreviewSettings(tx: Transaction, gymId: string) {
  const [row] = await tx.select({ currency: gyms.currency, address: gyms.address, bankDebitsEnabled: gyms.bankDebitsEnabled })
    .from(gyms).where(eq(gyms.id, gymId));
  if (!row) throw new AppError('not_found', 'Gym not found');
  const stored = storedAddress(row.address).country;
  const country = typeof stored === 'string' ? stored : null;
  return { currency: row.currency, country, bankDebitsEnabled: row.bankDebitsEnabled };
}
