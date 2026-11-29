// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { revisionSchema } from '../common.js';
import { privateBookingAudienceSchema, privatePaymentModeSchema, privateStartStepSchema } from './common.js';

/** The gym's private lesson rules. `revision` is the gym's, shared with the other settings. */
export const privateLessonSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  /** Who books online. */
  audience: privateBookingAudienceSchema,
  paymentMode: privatePaymentModeSchema,
  waiversRequired: z.boolean(),
  lateCancelKeeps: z.boolean(),
  /** Bookable starts end this many days after now. */
  windowDays: z.int().min(1).max(365),
  /** Bookable starts begin this many hours after now. */
  minNoticeHours: z.int().min(0).max(168),
  /** A booking may be cancelled until this many hours before its start. */
  cutoffHours: z.int().min(0).max(168),
  stepMinutes: privateStartStepSchema,
  revision: revisionSchema,
});
export type PrivateLessonSettings = z.infer<typeof privateLessonSettingsSchema>;
export const updatePrivateLessonSettingsRequestSchema = privateLessonSettingsSchema.omit({ revision: true }).partial()
  .extend({ revision: revisionSchema }).refine((value) => Object.keys(value).length > 1, 'Supply at least one change');
export type UpdatePrivateLessonSettingsRequest = z.infer<typeof updatePrivateLessonSettingsRequestSchema>;
export const privateLessonSettingsResponseSchema = z.strictObject({ data: privateLessonSettingsSchema });

const manage = { kind: 'staff', capability: 'settings.manage' } as const;
export const privateLessonSettingsContracts = {
  getPrivateLessonSettings: { method: 'get', path: '/api/settings/private-lessons', permission: manage,
    response: privateLessonSettingsResponseSchema },
  updatePrivateLessonSettings: { method: 'patch', path: '/api/settings/private-lessons', permission: manage,
    description: 'Changes apply to new bookings. A stale revision answers 409.',
    body: updatePrivateLessonSettingsRequestSchema, response: privateLessonSettingsResponseSchema },
} as const satisfies Record<string, EndpointContract>;
