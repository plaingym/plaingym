// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { idSchema, instantSchema, revisionSchema } from './common.js';
import type { RoutePermission } from '../permissions.js';

const manage = { kind: 'staff', capability: 'timers.manage' } as const satisfies RoutePermission;
const open = { kind: 'public' } as const satisfies RoutePermission;
/** A gym keeps at most this many round timers. */
export const roundTimerLimit = 50;
/** A timer's public key: 128 random bits as base64url, in its page's address. Never changed by an edit; staff can replace it. */
export const timerPublicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const settingsShape = {
  name: z.string().trim().min(1).max(100),
  rounds: z.int32().min(1).max(50),
  /** 10 seconds to 60 minutes. */
  roundSeconds: z.int32().min(10).max(3600),
  /** The rest between rounds: up to 10 minutes; none after the last round. */
  restSeconds: z.int32().min(0).max(600),
  /** The get-ready countdown before round 1; 0 for none. */
  prepSeconds: z.int32().min(0).max(60),
  /** The warning at this many seconds left in each round; 0 for none. Shorter than the round. */
  warningSeconds: z.int32().min(0).max(60),
};
const warningInRound = { check: (value: { warningSeconds: number; roundSeconds: number }) => value.warningSeconds < value.roundSeconds,
  issue: { path: ['warningSeconds'], message: 'The warning must be shorter than the round' } };
export const roundTimerSettingsSchema = z.strictObject(settingsShape).refine(warningInRound.check, warningInRound.issue);
export const createRoundTimerRequestSchema = roundTimerSettingsSchema;
/** A ready-made timer a content pack suggests: its ID, stable within the pack, and the settings a new timer starts from. */
export const timerPresetSchema = roundTimerSettingsSchema.safeExtend({ id: z.string().regex(/^[a-z][a-z0-9-]*$/) });
/** The presets of each content pack that has any; `applied` when this gym has applied the pack. Applied packs come first. */
export const timerPresetListResponseSchema = z.strictObject({ data: z.array(z.strictObject({
  packId: z.string().regex(/^[a-z][a-z0-9-]*$/), packName: z.string().min(1), applied: z.boolean(),
  presets: z.array(timerPresetSchema).min(1),
})) });
/** Saving a timer's settings resets its run to idle. */
export const updateRoundTimerRequestSchema = z.strictObject({ ...settingsShape, revision: revisionSchema })
  .refine(warningInRound.check, warningInRound.issue);
export const deleteRoundTimerRequestSchema = z.strictObject({ revision: revisionSchema });

export const timerRunStatusSchema = z.enum(['idle', 'running', 'paused']);
/**
 * The shared run every screen follows. A running run has counted `elapsedMs` before `startedAt` and keeps counting from
 * it; a paused one holds `elapsedMs`. `revision` moves on with every run action and every settings save.
 */
export const timerRunSchema = z.strictObject({
  status: timerRunStatusSchema, startedAt: instantSchema.nullable(), elapsedMs: z.int().min(0), revision: revisionSchema,
});
export const timerRunActionSchema = z.enum(['start', 'pause', 'resume', 'reset']);
/** A run action names the run revision it was decided on; a stale one is a conflict and the control reads the state again. */
export const timerRunRequestSchema = z.strictObject({ action: timerRunActionSchema, runRevision: revisionSchema });

export const roundTimerSchema = z.strictObject({
  id: idSchema, ...settingsShape, name: z.string().min(1), publicKey: timerPublicKeySchema,
  run: timerRunSchema, revision: revisionSchema, createdAt: instantSchema,
});
export const roundTimerResponseSchema = z.strictObject({ data: roundTimerSchema });
/** The gym's timers, with the server's time so the admin's countdowns correct its clock as a timer screen does. */
export const roundTimerListResponseSchema = z.strictObject({ data: z.array(roundTimerSchema).max(roundTimerLimit), serverTime: instantSchema });
export const roundTimerParamsSchema = z.strictObject({ id: idSchema });
/** A new public address names the timer's revision; the old key stops working at once and the run is kept. */
export const newTimerPublicKeyRequestSchema = z.strictObject({ revision: revisionSchema });
export const deleteRoundTimerResponseSchema = z.strictObject({ data: z.strictObject({ id: idSchema }) });

/** What a timer screen reads: the timer's settings and shared run, and the server's time to correct the screen's clock. No IDs. */
export const timerStateSchema = z.strictObject({
  ...settingsShape, name: z.string().min(1), run: timerRunSchema, serverTime: instantSchema,
});
export const timerStateResponseSchema = z.strictObject({ data: timerStateSchema });
/** Unknown, malformed and other gyms' keys alike are not found. */
export const timerScreenParamsSchema = z.strictObject({ key: z.string().max(64) });
export const displayTimerParamsSchema = z.strictObject({ token: z.string().max(128), key: z.string().max(64) });

/** Staff timer settings and run control (Settings → Timers). */
export const timerContracts = {
  presets: { method: 'get', path: '/api/timer-presets', permission: manage, response: timerPresetListResponseSchema },
  list: { method: 'get', path: '/api/timers', permission: manage, response: roundTimerListResponseSchema },
  get: { method: 'get', path: '/api/timers/{id}', permission: manage, params: roundTimerParamsSchema, response: roundTimerResponseSchema },
  create: { method: 'post', path: '/api/timers', permission: manage, body: createRoundTimerRequestSchema, response: roundTimerResponseSchema, successStatus: 201 },
  update: { method: 'put', path: '/api/timers/{id}', permission: manage, params: roundTimerParamsSchema, body: updateRoundTimerRequestSchema, response: roundTimerResponseSchema },
  remove: { method: 'delete', path: '/api/timers/{id}', permission: manage, params: roundTimerParamsSchema, body: deleteRoundTimerRequestSchema, response: deleteRoundTimerResponseSchema },
  run: { method: 'post', path: '/api/timers/{id}/run', permission: manage, params: roundTimerParamsSchema, body: timerRunRequestSchema, response: roundTimerResponseSchema },
  newPublicKey: { method: 'post', path: '/api/timers/{id}/public-key', permission: manage, params: roundTimerParamsSchema,
    body: newTimerPublicKeyRequestSchema, response: roundTimerResponseSchema },
} as const satisfies Record<string, EndpointContract>;

/**
 * Timer screens: the public state each screen reads (`/timer/{key}`, no sign-in), and run control through the gym's
 * display link, whose middleware checks the token before validation.
 */
export const timerScreenContracts = {
  state: { method: 'get', path: '/timer/{key}/state', permission: open, params: timerScreenParamsSchema, response: timerStateResponseSchema },
  displayRun: { method: 'post', path: '/display/{token}/timers/{key}/run', permission: open, params: displayTimerParamsSchema,
    body: timerRunRequestSchema, response: timerStateResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type RoundTimerSettings = z.infer<typeof roundTimerSettingsSchema>;
export type CreateRoundTimerRequest = z.infer<typeof createRoundTimerRequestSchema>;
export type TimerPreset = z.infer<typeof timerPresetSchema>;
export type TimerPresetListResponse = z.infer<typeof timerPresetListResponseSchema>;
export type TimerPresetGroup = TimerPresetListResponse['data'][number];
export type UpdateRoundTimerRequest = z.infer<typeof updateRoundTimerRequestSchema>;
export type NewTimerPublicKeyRequest = z.infer<typeof newTimerPublicKeyRequestSchema>;
export type TimerRun = z.infer<typeof timerRunSchema>;
export type TimerRunAction = z.infer<typeof timerRunActionSchema>;
export type TimerRunRequest = z.infer<typeof timerRunRequestSchema>;
export type RoundTimer = z.infer<typeof roundTimerSchema>;
export type RoundTimerResponse = z.infer<typeof roundTimerResponseSchema>;
export type RoundTimerListResponse = z.infer<typeof roundTimerListResponseSchema>;
export type TimerState = z.infer<typeof timerStateSchema>;
export type TimerStateResponse = z.infer<typeof timerStateResponseSchema>;
