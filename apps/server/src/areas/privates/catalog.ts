// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  forGym, privateInstructorRates, privateInstructors, privateLessonTypes, privateLessonTypeTaxRates, staffProfiles, taxRates,
  revisionGuard, assertRevised, RevisionConflictError, uuidv7, writeAudit, type Transaction,
} from '@plaingym/db';
import { AppError, createTranslator, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { minorUnitStep, onMinorUnitStep } from '@plaingym/shared/money';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { gymSettingsAccessor } from '../settings/settings.js';
import messages from '../../../../../locales/en/privates/catalog.json' with { type: 'json' };

export const t = createTranslator({ 'privates/catalog': messages });
export const lessonTypeCreated = 'privates.lesson_type.created';
export const lessonTypeUpdated = 'privates.lesson_type.updated';

export interface PrivatesCatalogOptions { scope?: typeof forGym; clock?: Clock; settings?: GymSettingsAccessor }
type LessonTypeRow = typeof privateLessonTypes.$inferSelect;
type Prices = readonly { instructorId: string; amountCents: number }[];

export function privatesAudit(tx: Transaction, context: MutationContext, clock: Clock,
  action: string, targetType: string, targetId: string, before?: unknown, after?: unknown) {
  return writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
    ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
    action, targetType, targetId, occurredAt: clock.now(), before, after });
}
const missing = <T>(row: T | undefined, message = t('privates/catalog:notFound')): T => {
  if (!row) throw new AppError('not_found', message);
  return row;
};
/** Every price sits on the step of the currency it is charged in (`@plaingym/shared/money`). */
function checkPrices(prices: Prices, currency: string) {
  if (prices.some(row => !onMinorUnitStep(row.amountCents, currency)))
    throw new AppError('invalid_request', t('privates/catalog:priceStep', { currency, step: minorUnitStep(currency) }));
}
async function taxLinks(tx: Transaction, ids: readonly string[]) {
  if (!ids.length) return [];
  return tx.select({ lessonTypeId: privateLessonTypeTaxRates.lessonTypeId, taxRateId: privateLessonTypeTaxRates.taxRateId })
    .from(privateLessonTypeTaxRates).where(inArray(privateLessonTypeTaxRates.lessonTypeId, [...ids])).orderBy(asc(privateLessonTypeTaxRates.taxRateId));
}
/** A type's instructors are exactly its rate rows, by display name. */
async function rateRows(tx: Transaction, ids: readonly string[]) {
  if (!ids.length) return [];
  return tx.select({ lessonTypeId: privateInstructorRates.lessonTypeId, instructorId: privateInstructorRates.instructorId,
    displayName: staffProfiles.displayName, amountCents: privateInstructorRates.amountCents })
    .from(privateInstructorRates)
    .innerJoin(privateInstructors, and(eq(privateInstructors.gymId, privateInstructorRates.gymId), eq(privateInstructors.id, privateInstructorRates.instructorId)))
    .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId)))
    .where(inArray(privateInstructorRates.lessonTypeId, [...ids]))
    .orderBy(asc(staffProfiles.displayName), asc(privateInstructorRates.instructorId));
}
async function present(tx: Transaction, rows: readonly LessonTypeRow[]) {
  const ids = rows.map(row => row.id), links = await taxLinks(tx, ids), rates = await rateRows(tx, ids);
  return rows.map(({ gymId: _gymId, createdAt: _createdAt, ...row }) => c.privateLessonTypeSchema.parse({ ...row,
    taxRateIds: links.filter(link => link.lessonTypeId === row.id).map(link => link.taxRateId),
    instructors: rates.filter(rate => rate.lessonTypeId === row.id)
      .map(({ instructorId, displayName, amountCents }) => ({ instructorId, displayName, amountCents })) }));
}
const presentOne = async (tx: Transaction, row: LessonTypeRow) => (await present(tx, [row]))[0]!;

/**
 * Share-locks the named tax rates in ID order. Call it before reading the type's links, so an archive that detaches a
 * rate can't be undone by an edit waiting behind it. Returns the archived ones.
 */
async function lockTaxes(tx: Transaction, ids: readonly string[]) {
  const rows = ids.length ? await tx.select({ id: taxRates.id, active: taxRates.active }).from(taxRates)
    .where(inArray(taxRates.id, [...ids])).orderBy(asc(taxRates.id)).for('share') : [];
  if (rows.length !== ids.length) throw new AppError('not_found', t('privates/catalog:taxNotFound'));
  return rows.filter(row => !row.active).map(row => row.id);
}
/** A rate already on the type (`linked`, read after the rates were locked) may stay after it was archived; a new one can't. */
function refuseInactiveTaxes(inactive: readonly string[], linked: readonly string[] = []) {
  if (inactive.some(id => !linked.includes(id)))
    throw new AppError('conflict', t('privates/catalog:taxInactive'), { reason: ['tax_rate_inactive'] });
}
/**
 * Share-locks the named instructors in ID order, before the lesson type, the same order a booking locks them in. An
 * instructor of another gym is not found. Returns the ones who stopped teaching privates.
 */
async function lockInstructors(tx: Transaction, ids: readonly string[]) {
  const rows = ids.length ? await tx.select({ id: privateInstructors.id, active: privateInstructors.active }).from(privateInstructors)
    .where(inArray(privateInstructors.id, [...ids])).orderBy(asc(privateInstructors.id)).for('share') : [];
  if (rows.length !== ids.length) throw new AppError('not_found', t('privates/catalog:instructorNotFound'));
  return rows.filter(row => !row.active).map(row => row.id);
}
/** One who stopped teaching privates may keep a rate they already have (`current`, read under the type lock) but can't be given a new one. */
function refuseInactive(inactive: readonly string[], current: readonly string[] = []) {
  if (inactive.some(id => !current.includes(id)))
    throw new AppError('conflict', t('privates/catalog:instructorInactive'), { reason: ['instructor_inactive'] });
}

/** Lesson types, their tax links and their instructors' rates commit together with their audit. No booking is changed. */
export function createPrivatesCatalogService(options: PrivatesCatalogOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, settings = options.settings ?? gymSettingsAccessor;
  return {
    async list(gymId: string, input: unknown) {
      const query = c.privateLessonTypeListQuerySchema.parse(input);
      return scope(gymId, async tx => {
        const where = query.active === undefined ? undefined : eq(privateLessonTypes.active, query.active);
        const total = await tx.$count(privateLessonTypes, where);
        const rows = await tx.select().from(privateLessonTypes).where(where)
          .orderBy(asc(privateLessonTypes.name), asc(privateLessonTypes.id)).limit(query.limit).offset(query.offset);
        return { data: await present(tx, rows), pagination: { limit: query.limit, offset: query.offset, total } };
      });
    },
    async get(gymId: string, id: string) {
      return scope(gymId, async tx => presentOne(tx, missing((await tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.id, id)))[0])));
    },
    async create(context: MutationContext, input: c.CreatePrivateLessonTypeRequest) {
      const { taxRateIds, instructors, ...data } = c.createPrivateLessonTypeRequestSchema.parse(input);
      // The type's currency is the gym's; the currency is locked once private lessons exist.
      const { currency } = await settings.get(context.gymId);
      checkPrices(instructors, currency);
      return scope(context.gymId, async tx => {
        refuseInactive(await lockInstructors(tx, instructors.map(row => row.instructorId)));
        refuseInactiveTaxes(await lockTaxes(tx, taxRateIds));
        const now = clock.now(), id = uuidv7(now.getTime());
        const row = missing((await tx.insert(privateLessonTypes).values({ ...data, currency, id, gymId: context.gymId, createdAt: now }).returning())[0]);
        if (taxRateIds.length) await tx.insert(privateLessonTypeTaxRates).values(taxRateIds.map(taxRateId =>
          ({ id: uuidv7(), gymId: context.gymId, lessonTypeId: id, taxRateId, createdAt: now })));
        if (instructors.length) await tx.insert(privateInstructorRates).values(instructors.map(rate =>
          ({ id: uuidv7(), gymId: context.gymId, lessonTypeId: id, instructorId: rate.instructorId, amountCents: rate.amountCents, createdAt: now })));
        const result = await presentOne(tx, row);
        await privatesAudit(tx, context, clock, lessonTypeCreated, 'private_lesson_type', id, undefined, result);
        return result;
      });
    },
    async update(context: MutationContext, id: string, input: c.UpdatePrivateLessonTypeRequest) {
      const { revision, taxRateIds, instructors, ...changes } = c.updatePrivateLessonTypeRequestSchema.parse(input);
      return scope(context.gymId, async tx => {
        // The instructors are locked before the type, as a booking locks them; the type's rates are read under the type lock.
        const inactive = await lockInstructors(tx, instructors?.map(row => row.instructorId) ?? []);
        const before = missing((await tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.id, id)).for('update'))[0]);
        // A save from an outdated screen is told to reload before any rule about what it sent.
        if (before.revision !== revision) throw new RevisionConflictError();
        // The tax rates are locked before the type's links are read, as `lockTaxes` says.
        const inactiveTaxes = taxRateIds ? await lockTaxes(tx, taxRateIds) : [];
        const shown = await presentOne(tx, before);
        refuseInactive(inactive, shown.instructors.map(row => row.instructorId));
        if (instructors) checkPrices(instructors, before.currency);
        refuseInactiveTaxes(inactiveTaxes, shown.taxRateIds);
        const guard = revisionGuard(privateLessonTypes.revision, revision);
        const row = assertRevised(await tx.update(privateLessonTypes).set({ ...changes, revision: guard.next })
          .where(and(eq(privateLessonTypes.id, id), guard.matches)).returning());
        const now = clock.now();
        if (taxRateIds) {
          await tx.delete(privateLessonTypeTaxRates).where(eq(privateLessonTypeTaxRates.lessonTypeId, id));
          if (taxRateIds.length) await tx.insert(privateLessonTypeTaxRates).values(taxRateIds.map(taxRateId =>
            ({ id: uuidv7(), gymId: context.gymId, lessonTypeId: id, taxRateId, createdAt: now })));
        }
        if (instructors) await replaceRates(tx, context.gymId, id, instructors, now);
        const result = await presentOne(tx, row);
        await privatesAudit(tx, context, clock, lessonTypeUpdated, 'private_lesson_type', id, shown, result);
        return result;
      });
    },
  };
}
/**
 * The type's rate rows become exactly the given list: a removed instructor's row is deleted, a changed price is updated,
 * a new instructor gets a row. Bookings keep the price they were made at, so none is touched.
 */
async function replaceRates(tx: Transaction, gymId: string, lessonTypeId: string, prices: Prices, now: Date) {
  const current = await tx.select().from(privateInstructorRates).where(eq(privateInstructorRates.lessonTypeId, lessonTypeId))
    .orderBy(asc(privateInstructorRates.id)).for('update');
  const wanted = new Map(prices.map(row => [row.instructorId, row.amountCents]));
  const removed = current.filter(row => !wanted.has(row.instructorId)).map(row => row.id);
  if (removed.length) await tx.delete(privateInstructorRates).where(inArray(privateInstructorRates.id, removed));
  for (const row of current) {
    const amountCents = wanted.get(row.instructorId);
    if (amountCents !== undefined && amountCents !== row.amountCents)
      await tx.update(privateInstructorRates).set({ amountCents, revision: row.revision + 1 }).where(eq(privateInstructorRates.id, row.id));
  }
  const kept = new Set(current.map(row => row.instructorId)), added = prices.filter(row => !kept.has(row.instructorId));
  if (added.length) await tx.insert(privateInstructorRates).values(added.map(rate =>
    ({ id: uuidv7(), gymId, lessonTypeId, instructorId: rate.instructorId, amountCents: rate.amountCents, createdAt: now })));
}
export type PrivatesCatalogService = ReturnType<typeof createPrivatesCatalogService>;
