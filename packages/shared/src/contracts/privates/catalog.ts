// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { amountCentsSchema, currencySchema, idSchema, listResponseSchema, paginationSchema, revisionSchema } from '../common.js';

/** A lesson lasts 15 minutes to 4 hours, in steps of 15 minutes. */
export const privateLessonDurationSchema = z.int32().min(15).max(240)
  .refine(value => value % 15 === 0, 'A lesson lasts a whole number of 15-minute steps.');
const nameSchema = z.string().trim().min(1).max(100);
const descriptionSchema = z.string().trim().max(2000).nullable().transform(value => value || null);
const taxRateIdsSchema = z.array(idSchema).max(20).refine(ids => new Set(ids).size === ids.length, 'Tax rates must be distinct.');
/**
 * Each instructor who teaches the type, with their own price in the gym's currency. The service checks the price is on
 * the currency's charge step and every instructor is the gym's.
 */
export const privateInstructorPriceSchema = z.strictObject({ instructorId: idSchema, amountCents: amountCentsSchema.nonnegative() });
const instructorPricesSchema = z.array(privateInstructorPriceSchema).max(100)
  .refine(rows => new Set(rows.map(row => row.instructorId)).size === rows.length, 'Instructors must be distinct.');

const lessonTypeFields = {
  name: nameSchema, description: descriptionSchema, durationMinutes: privateLessonDurationSchema, active: z.boolean(),
  taxRateIds: taxRateIdsSchema, instructors: instructorPricesSchema,
};
/** The type's currency is the gym's; the request never names it. */
export const createPrivateLessonTypeRequestSchema = z.strictObject({
  ...lessonTypeFields, description: descriptionSchema.default(null), active: z.boolean().default(true),
  taxRateIds: taxRateIdsSchema.default([]), instructors: instructorPricesSchema.default([]),
});
/** `instructors`, when given, replaces the whole list: an instructor left out no longer teaches the type. */
export const updatePrivateLessonTypeRequestSchema = z.strictObject({
  name: nameSchema.optional(), description: descriptionSchema.optional(), durationMinutes: privateLessonDurationSchema.optional(),
  active: z.boolean().optional(), taxRateIds: taxRateIdsSchema.optional(), instructors: instructorPricesSchema.optional(),
  revision: revisionSchema,
}).refine(value => Object.keys(value).some(key => key !== 'revision'), 'Supply a change.');
export const privateLessonTypeInstructorSchema = z.strictObject({
  instructorId: idSchema, displayName: z.string(), amountCents: amountCentsSchema.nonnegative(),
});
export const privateLessonTypeSchema = z.strictObject({
  id: idSchema, name: z.string(), description: z.string().nullable(), durationMinutes: z.int32(), active: z.boolean(),
  taxRateIds: z.array(idSchema), instructors: z.array(privateLessonTypeInstructorSchema), currency: currencySchema,
  revision: revisionSchema,
});
export const privateLessonTypeListQuerySchema = paginationSchema.extend({
  active: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
});
export const privateLessonTypeResponseSchema = z.strictObject({ data: privateLessonTypeSchema });
export const privateLessonTypeListResponseSchema = listResponseSchema(privateLessonTypeSchema);

/** A staff profile marked as teaching privates. An inactive instructor keeps their rates and bookings but has no open times. */
export const privateInstructorSchema = z.strictObject({
  id: idSchema, staffProfileId: idSchema, displayName: z.string(), active: z.boolean(), revision: revisionSchema,
});
/** Creates the instructor the first time (without `revision`); later changes give the instructor's `revision`. */
export const setPrivateInstructorRequestSchema = z.strictObject({ active: z.boolean(), revision: revisionSchema.optional() });
export const privateInstructorListQuerySchema = paginationSchema;
export const privateInstructorResponseSchema = z.strictObject({ data: privateInstructorSchema });
export const privateInstructorListResponseSchema = listResponseSchema(privateInstructorSchema);

export const privateLessonTypeParamsSchema = z.strictObject({ lessonTypeId: idSchema });
export const privateInstructorParamsSchema = z.strictObject({ staffProfileId: idSchema });

export type PrivateLessonType = z.infer<typeof privateLessonTypeSchema>;
export type PrivateLessonTypeInstructor = z.infer<typeof privateLessonTypeInstructorSchema>;
export type CreatePrivateLessonTypeRequest = z.input<typeof createPrivateLessonTypeRequestSchema>;
export type UpdatePrivateLessonTypeRequest = z.input<typeof updatePrivateLessonTypeRequestSchema>;
export type PrivateInstructor = z.infer<typeof privateInstructorSchema>;
export type SetPrivateInstructorRequest = z.infer<typeof setPrivateInstructorRequestSchema>;

const teach = { kind: 'staff', capability: 'privates.teach' } as const;
const manage = { kind: 'staff', capability: 'privates.manage' } as const;

/**
 * Lesson types, their instructors' prices, and who teaches privates. Declarations only; the routes exist only while the
 * gym has private lessons on. Stale revisions answer conflict (409).
 */
export const privatesCatalogContracts = {
  listLessonTypes: { method: 'get', path: '/api/privates/lesson-types', permission: teach,
    query: privateLessonTypeListQuerySchema, response: privateLessonTypeListResponseSchema, successStatus: 200 },
  getLessonType: { method: 'get', path: '/api/privates/lesson-types/{lessonTypeId}', permission: teach,
    params: privateLessonTypeParamsSchema, response: privateLessonTypeResponseSchema, successStatus: 200 },
  createLessonType: { method: 'post', path: '/api/privates/lesson-types', permission: manage,
    body: createPrivateLessonTypeRequestSchema, response: privateLessonTypeResponseSchema, successStatus: 201 },
  updateLessonType: { method: 'patch', path: '/api/privates/lesson-types/{lessonTypeId}', permission: manage,
    params: privateLessonTypeParamsSchema, body: updatePrivateLessonTypeRequestSchema, response: privateLessonTypeResponseSchema, successStatus: 200 },
  listInstructors: { method: 'get', path: '/api/privates/instructors', permission: teach,
    query: privateInstructorListQuerySchema, response: privateInstructorListResponseSchema, successStatus: 200 },
  setInstructor: { method: 'put', path: '/api/privates/instructors/{staffProfileId}', permission: manage,
    params: privateInstructorParamsSchema, body: setPrivateInstructorRequestSchema, response: privateInstructorResponseSchema, successStatus: 200 },
} as const satisfies Record<string, EndpointContract>;
