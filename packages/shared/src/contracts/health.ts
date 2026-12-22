// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { dateSchema, idSchema, instantSchema, moneySchema, revisionSchema } from './common.js';
import type { RoutePermission } from '../permissions.js';

/** Every built-in tile is present even while its provider is not configured. */
export const healthTileIds = [
  'last_backup', 'failed_jobs', 'smtp', 'disk', 'version', 'stripe_webhooks',
  'last_charge_run', 'automatic_updates', 'update_available', 'google_login', 'sms', 'invoice_effects',
  'customer_redactions',
] as const;
export const healthTileIdSchema = z.enum(healthTileIds);
export const healthStatusSchema = z.enum(['healthy', 'warning', 'error', 'not_configured', 'unavailable']);
const count = z.int().nonnegative();
const common = { status: healthStatusSchema, checkedAt: instantSchema.nullable(), message: z.string() };
/** Why a backup destination call failed, classified from the error's status and code; never upstream text. */
export const backupFailureCauseSchema = z.enum(['credentials_rejected', 'bucket_missing', 'endpoint_unreachable', 'access_denied', 'other']);
export const backupHealthDetailsSchema = z.strictObject({
  latestRestorableAt: instantSchema.nullable(), ageSeconds: count.nullable(), overdue: z.boolean(),
  /** A verified destination has no complete snapshot known to use the current recipient. False when the check failed. */
  noneUnderCurrentKey: z.boolean().default(false),
  pruningHeld: z.boolean().default(false),
  damagedGuardSnapshot: idSchema.nullable().default(null),
  missingGuardSnapshot: idSchema.nullable().default(null),
  /** The inventory check failed for a known destination cause; null when it passed or failed otherwise. */
  destinationFailure: backupFailureCauseSchema.nullable().default(null),
  retainedBytes: count, retentionBudgetBytes: count, pruningStopped: z.boolean(), keyReminder: z.boolean(),
});
export const failedJobsHealthDetailsSchema = z.strictObject({
  failed: count, pending: count, running: count, oldestFailureAt: instantSchema.nullable(),
  /**
   * An opaque digest of the unacknowledged failed jobs counted in `failed`, each by its ID, failure time and failure
   * count; Acknowledge failed jobs sends it back.
   */
  failedVersion: z.string().min(1).max(64),
});
export const smtpHealthDetailsSchema = z.strictObject({ configured: z.boolean(), lastTestAt: instantSchema.nullable() });
export const smsHealthDetailsSchema = z.strictObject({
  configured: z.boolean(), memberSmsEnabled: z.boolean(), sentToday: count, refusedToday: count,
  smsDailyCap: count.positive(), lastTestAt: instantSchema.nullable(), lastTestResult: z.enum(['sent', 'failed']).nullable(),
});
const diskVolumeDetailsSchema = z.strictObject({
  totalBytes: count.positive(), availableBytes: count,
}).refine((value) => value.availableBytes <= value.totalBytes, 'Available space exceeds total space');
/**
 * Filesystem capacity, not directory sizes. `sameFilesystem` is true only when an uploads and a backup staging path are
 * both configured on the same device and their capacity difference is at most 64 MiB and at most 0.1% relative to the larger total.
 * The page then shows one pair of figures using the lower free space. Volumes may share a filesystem; never add their figures.
 */
export const diskHealthDetailsSchema = z.strictObject({
  uploads: diskVolumeDetailsSchema,
  /** Null when this install has no backup staging directory configured. */
  backupStaging: diskVolumeDetailsSchema.nullable(),
  /** True when both paths are on the same device and the capacity difference is at most 64 MiB and at most 0.1% relative to the larger total. */
  sameFilesystem: z.boolean(),
}).refine((value) => !value.sameFilesystem || value.backupStaging !== null, 'A shared filesystem requires both volumes');
export const versionHealthDetailsSchema = z.strictObject({ version: z.string().min(1), sourceUrl: z.url({ protocol: /^https?$/ }) });
export const webhookHealthDetailsSchema = z.strictObject({
  lastReceivedAt: instantSchema.nullable(), lastProcessedAt: instantSchema.nullable(), pending: count, failed: count,
});
export const chargeRunHealthDetailsSchema = z.strictObject({
  lastStartedAt: instantSchema.nullable(), lastCompletedAt: instantSchema.nullable(),
  result: z.enum(['never_run', 'running', 'succeeded', 'failed']),
  invoicesProcessed: count, failures: count,
});
/** The last automatic patch update attempt. `skipped` changed nothing; the tile's message says why. */
export const automaticUpdatesHealthDetailsSchema = z.strictObject({
  enabled: z.boolean(), lastAttemptAt: instantSchema.nullable(),
  result: z.enum(['never_run', 'up_to_date', 'updated', 'rolled_back', 'failed', 'skipped']),
  fromVersion: z.string().min(1).nullable(), toVersion: z.string().min(1).nullable(),
});
/**
 * What a self-hosted install follows (`UPDATE_CHANNEL`): `stable` releases, or `nightly`, which also takes the nightly
 * prereleases. A response without it comes from an app that predates the setting, which follows stable releases.
 */
export const updateChannelSchema = z.enum(['stable', 'nightly']);
export const updateAvailableHealthDetailsSchema = z.strictObject({
  currentVersion: z.string().min(1), latestVersion: z.string().min(1), available: z.boolean(),
  releaseUrl: z.url({ protocol: /^https?$/ }).nullable(), channel: updateChannelSchema.optional(),
});
/**
 * Google sign-in: on when the install's configuration or (single-gym) the gym's stored client sets it. An `error` tile
 * says which `GOOGLE_*` variable is malformed and why; the app then starts without the install's client.
 */
export const googleLoginHealthDetailsSchema = z.strictObject({ configured: z.boolean() });
const stripeCustomerIdSchema = z.string().regex(/^cus_[A-Za-z0-9_]+$/).max(255);
/**
 * Stripe customers that may still hold an erased person's details. `abandoned` counts those the automatic cleanup gave up.
 * `waiting`, sent only when there are any, counts those whose cleanup waits because Stripe is disconnected: connecting the
 * account again finishes them. `customers` lists the first of both, those given up first. `household` is null for an erased
 * household's customer, and names the household to check for one it still uses, with a member whose page opens it. A
 * response without `customers` comes from an app that predates the list.
 */
export const customerRedactionsHealthDetailsSchema = z.strictObject({
  abandoned: count,
  waiting: count.optional(),
  customers: z.array(z.strictObject({ customerId: stripeCustomerIdSchema,
    household: z.strictObject({ id: idSchema, name: z.string(), memberId: idSchema.nullable() }).nullable(),
    waiting: z.literal(true).optional() })).optional(),
});
export const updateAvailableHealthTileSchema =z.strictObject({ ...common, id: z.literal('update_available'), details: updateAvailableHealthDetailsSchema.nullable() });
export const healthTileSchema = z.discriminatedUnion('id', [
  z.strictObject({ ...common, id: z.literal('last_backup'), details: backupHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('failed_jobs'), details: failedJobsHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('invoice_effects'), details: z.strictObject({ exhausted: count }).nullable() }),
  z.strictObject({ ...common, id: z.literal('customer_redactions'), details: customerRedactionsHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('smtp'), details: smtpHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('sms'), details: smsHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('disk'), details: diskHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('version'), details: versionHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('stripe_webhooks'), details: webhookHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('last_charge_run'), details: chargeRunHealthDetailsSchema.nullable() }),
  z.strictObject({ ...common, id: z.literal('automatic_updates'), details: automaticUpdatesHealthDetailsSchema.nullable() }),
  updateAvailableHealthTileSchema,
  z.strictObject({ ...common, id: z.literal('google_login'), details: googleLoginHealthDetailsSchema.nullable() }),
]).refine((value) => value.status !== 'healthy' || (value.details !== null && value.checkedAt !== null),
  'A healthy tile requires a successful check and its details');
export const healthResponseSchema = z.strictObject({ data: z.strictObject({
  generatedAt: instantSchema,
  tiles: z.array(healthTileSchema).length(healthTileIds.length).refine(
    (tiles) => new Set(tiles.map((tile) => tile.id)).size === healthTileIds.length,
    'Include every health tile exactly once',
  ),
}) });
/** Only the release check, for the admin shell's banner: it reads this instead of every tile. */
export const updateAvailableResponseSchema = z.strictObject({
  data: updateAvailableHealthTileSchema.refine((value) => value.status !== 'healthy' || (value.details !== null && value.checkedAt !== null),
    'A healthy tile requires a successful check and its details'),
});
/** Why a charge threw. A stopped run reports every cause but an outage; the list accepts all three. */
export const chargeFailureCauseSchema = z.enum(['provider_outage', 'needs_reconciliation', 'unexpected']);
/** One stopped charge run's invoices that still need staff. `number` is null for an invoice that had none when the run stopped. */
export const chargeFailureReportSchema = z.strictObject({
  runId: idSchema, day: dateSchema, reportedAt: instantSchema,
  failures: z.array(z.strictObject({ invoiceId: idSchema, number: z.int().positive().nullable(), cause: chargeFailureCauseSchema })).min(1),
});
export const chargeFailuresResponseSchema = z.strictObject({ data: z.array(chargeFailureReportSchema) });
export const effectKindSchema = z.enum(['receipt', 'activate_memberships', 'reverse_credits', 'dunning', 'retry', 'refund_duplicate', 'staff_notice']);
export const exhaustedEffectSchema = z.strictObject({
  effectId: idSchema, invoiceId: idSchema, number: z.int().positive().nullable(), kind: effectKindSchema,
  refund: moneySchema.nullable(), exhaustedAt: instantSchema,
});
export const exhaustedEffectsResponseSchema = z.strictObject({ data: z.array(exhaustedEffectSchema) });
export const effectActionRequestSchema = z.strictObject({ effectId: idSchema });
export const effectActionResponseSchema = z.strictObject({ data: z.strictObject({ changed: z.boolean() }) });
export type ExhaustedEffect = z.infer<typeof exhaustedEffectSchema>;
/**
 * Acknowledges exactly the failed jobs the Background jobs tile counted: `failedVersion` is the tile's digest of them, and
 * `through` the tile's `checkedAt`, kept for the audit.
 */
export const acknowledgeFailedJobsRequestSchema = z.strictObject({ through: instantSchema, failedVersion: z.string().min(1).max(64) });
export const acknowledgeFailedJobsResponseSchema = z.strictObject({ data: z.strictObject({ acknowledged: count }) });
/** Names a customer the Erased customers in Stripe tile lists, once staff deleted it, or removed the old details from it, in Stripe. */
export const confirmErasedCustomerRequestSchema = z.strictObject({ customerId: stripeCustomerIdSchema });
export const confirmErasedCustomerResponseSchema = z.strictObject({ data: z.strictObject({ confirmed: z.literal(true) }) });
/** The most reports one dismissal names: the list holds at most 90 days of reports. */
export const maxDismissedChargeRuns = 500;
/**
 * Name the reports to dismiss: one `runId`, or the `runIds` the list showed. Exactly one form is accepted, so
 * a body that names nothing is refused instead of dismissing every report, including one written after the list loaded.
 */
export const dismissChargeFailuresRequestSchema = z.union([
  z.strictObject({ runId: idSchema }),
  z.strictObject({ runIds: z.array(idSchema).min(1).max(maxDismissedChargeRuns) }),
]);
/** The invoices the dismissed reports still listed; the invoices themselves are unchanged. */
export const dismissChargeFailuresResponseSchema = z.strictObject({ data: z.strictObject({ dismissed: z.array(idSchema) }) });
/**
 * The owner's switch for automatic patch updates (on by default). The install's nightly timer reads it through the
 * app; `available` is false on an install that serves several gyms, where no timer reads it. `windowStart` is the hour
 * (gym time) the three-hour nightly window opens; it ends by midnight, so one window stays within one calendar date.
 */
const autoUpdateWindowStartSchema = z.int().min(0).max(21);
/**
 * What installs this server's updates (`UPDATER`): `sidecar`, the updater container beside the app, which also installs
 * an update the owner asks for ("Update now"), or `host`, the server's own `update.sh` and its timer.
 */
export const updaterSchema = z.enum(['sidecar', 'host']);
/** A release version as the update check names it, without its `v`: `1.2.3` or a nightly prerelease `1.3.0-nightly.4`. */
const releaseVersionSchema = z.string().max(64).regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-nightly\.[0-9]+)?$/);
/** The newer release the update check offers this install, with its release notes. */
export const autoUpdateOfferSchema = z.strictObject({ version: releaseVersionSchema, releaseUrl: z.url({ protocol: /^https?$/ }) });
/**
 * An owner's confirmed "Update now": the version, when and by whom. The app only stores it; the updater reads it and
 * checks the signed release manifest itself before it installs anything.
 */
export const autoUpdateRequestSchema = z.strictObject({ version: releaseVersionSchema, requestedAt: instantSchema, requestedBy: idSchema });
/** How the updater's attempt at a requested version ended, recorded when it cleared the request. */
export const autoUpdateRequestResultSchema = z.strictObject({ ...autoUpdateRequestSchema.shape,
  result: z.enum(['updated', 'rolled_back', 'failed']), attemptedAt: instantSchema });
/**
 * What the settings read adds to a stored request: `requestedByName`, the asking staff member's name in this gym, or null
 * once they're no longer on its staff. Absent from an app that predates it. Nothing new is stored.
 */
const requesterName = { requestedByName: z.string().nullable().optional() };
export const autoUpdateRequestViewSchema = z.strictObject({ ...autoUpdateRequestSchema.shape, ...requesterName });
export const autoUpdateRequestResultViewSchema = z.strictObject({ ...autoUpdateRequestResultSchema.shape, ...requesterName });
/**
 * `updater`, `offer`, `request`, `lastRequest` and `requestRevision` are absent from an app that predates "Update now".
 * `request` is the pending one (null when none), `lastRequest` how the latest finished one ended, and `requestRevision`
 * guards both the request and its cancel, apart from the switch's `revision`. `offer` is null while the update check
 * has nothing newer (or is off, or hasn't answered yet). `lapsedRequest` is a request the updater didn't install within a
 * day: `request` is then null, and the same cancel dismisses it. It is null where no updater container installs updates,
 * and absent from an app that predates it.
 */
export const autoUpdateSettingsSchema = z.strictObject({ enabled: z.boolean(), available: z.boolean(), revision: revisionSchema,
  windowStart: autoUpdateWindowStartSchema, channel: updateChannelSchema.optional(), updater: updaterSchema.optional(),
  offer: autoUpdateOfferSchema.nullable().optional(), request: autoUpdateRequestViewSchema.nullable().optional(),
  lapsedRequest: autoUpdateRequestViewSchema.nullable().optional(),
  lastRequest: autoUpdateRequestResultViewSchema.nullable().optional(), requestRevision: revisionSchema.optional() });
export const autoUpdateSettingsResponseSchema = z.strictObject({ data: autoUpdateSettingsSchema });
/** An omitted `windowStart` keeps the stored one. */
export const updateAutoUpdateSettingsRequestSchema = z.strictObject({ enabled: z.boolean(), revision: revisionSchema,
  windowStart: autoUpdateWindowStartSchema.optional() });
/** "Update now": the version the offer named, confirmed by the owner, and the request revision the page read. */
export const requestAutoUpdateRequestSchema = z.strictObject({ version: releaseVersionSchema, revision: revisionSchema, confirmed: z.literal(true) });
export const cancelAutoUpdateRequestSchema = z.strictObject({ revision: revisionSchema });
const manageSettings = { kind: 'staff', capability: 'settings.manage' } satisfies RoutePermission;
const manageIntegrations = { kind: 'staff', capability: 'integrations.manage' } satisfies RoutePermission;
export const manualBackupSchema = z.strictObject({
  requestId: idSchema, status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  requestedAt: instantSchema, completedAt: instantSchema.nullable(), snapshotId: idSchema.nullable(),
  failure: backupFailureCauseSchema.nullable().default(null),
});
export const backupControlSchema = z.strictObject({
  available: z.boolean(), configured: z.boolean(), pruningHeld: z.boolean(), revision: revisionSchema,
  manual: manualBackupSchema.nullable(),
});
export const backupControlResponseSchema = z.strictObject({ data: backupControlSchema });
export const backupControlContracts = {
  get: { method: 'get', path: '/api/health/backups', permission: manageSettings, response: backupControlResponseSchema },
  now: { method: 'post', path: '/api/health/backups/now', permission: manageSettings,
    body: z.strictObject({ requestId: idSchema }), response: backupControlResponseSchema },
  confirm: { method: 'post', path: '/api/health/backups/confirm-old-server-gone', permission: manageIntegrations,
    body: z.strictObject({ revision: revisionSchema, confirmed: z.literal(true) }), response: backupControlResponseSchema },
} as const satisfies Record<string, EndpointContract>;
export type BackupControl = z.infer<typeof backupControlSchema>;
export type ManualBackup = z.infer<typeof manualBackupSchema>;
export type BackupFailureCause = z.infer<typeof backupFailureCauseSchema>;
/** Owners only, like the email, payment and backup settings. */
export const autoUpdateContracts = {
  get: { method: 'get', path: '/api/health/auto-update', permission: manageIntegrations, response: autoUpdateSettingsResponseSchema },
  update: { method: 'put', path: '/api/health/auto-update', permission: manageIntegrations,
    description: 'Turns automatic patch updates on or off. A stale revision answers 409.',
    body: updateAutoUpdateSettingsRequestSchema, response: autoUpdateSettingsResponseSchema },
  request: { method: 'post', path: '/api/health/auto-update/request', permission: manageIntegrations,
    description: 'Asks the updater to install the version the update check offers ("Update now"). Only where the updater '
      + 'container installs updates; a version the check does not offer, a stale request revision or an install that serves '
      + 'several gyms answers 409. The app stores the request and never installs anything itself.',
    body: requestAutoUpdateRequestSchema, response: autoUpdateSettingsResponseSchema },
  cancel: { method: 'post', path: '/api/health/auto-update/request/cancel', permission: manageIntegrations,
    description: 'Withdraws a pending update request, or dismisses one that lapsed. A stale request revision answers 409.',
    body: cancelAutoUpdateRequestSchema, response: autoUpdateSettingsResponseSchema },
} as const satisfies Record<string, EndpointContract>;
export const healthContracts = {
  get: { method: 'get', path: '/api/health', permission: manageSettings, response: healthResponseSchema },
  getUpdate: { method: 'get', path: '/api/health/update', permission: manageSettings, response: updateAvailableResponseSchema },
  listChargeFailures: { method: 'get', path: '/api/health/charge-failures', permission: manageSettings,
    response: chargeFailuresResponseSchema },
  dismissChargeFailures: { method: 'post', path: '/api/health/charge-failures/dismiss', permission: manageSettings,
    body: dismissChargeFailuresRequestSchema, response: dismissChargeFailuresResponseSchema },
  listEffectFailures: { method: 'get', path: '/api/health/effect-failures', permission: manageSettings,
    response: exhaustedEffectsResponseSchema },
  retryEffect: { method: 'post', path: '/api/health/effect-failures/retry', permission: manageSettings,
    body: effectActionRequestSchema, response: effectActionResponseSchema },
  dismissEffect: { method: 'post', path: '/api/health/effect-failures/dismiss', permission: manageSettings,
    body: effectActionRequestSchema, response: effectActionResponseSchema },
  acknowledgeFailedJobs: { method: 'post', path: '/api/health/failed-jobs/acknowledge', permission: manageSettings,
    description: 'Acknowledges the failed jobs the Background jobs tile counted. When that set changed since `failedVersion` was read, '
      + 'it answers 409 and acknowledges nothing.',
    body: acknowledgeFailedJobsRequestSchema, response: acknowledgeFailedJobsResponseSchema },
  confirmErasedCustomer: { method: 'post', path: '/api/health/erased-customers/confirm', permission: manageSettings,
    description: 'Records that staff deleted an erased household\'s customer in Stripe, or removed an erased person\'s details from a '
      + 'household\'s customer there, so the app stops trying. Only a customer the Erased customers in Stripe tile lists, given up or '
      + 'waiting for Stripe to be connected; any other answers 404. Nothing is sent to Stripe.',
    body: confirmErasedCustomerRequestSchema, response: confirmErasedCustomerResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type HealthTileId = z.infer<typeof healthTileIdSchema>;
export type HealthStatus = z.infer<typeof healthStatusSchema>;
export type HealthTile = z.infer<typeof healthTileSchema>;
export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type BackupHealthDetails = z.infer<typeof backupHealthDetailsSchema>;
export type CustomerRedactionsHealthDetails = z.infer<typeof customerRedactionsHealthDetailsSchema>;
export type FailedJobsHealthDetails = z.infer<typeof failedJobsHealthDetailsSchema>;
export type SmtpHealthDetails = z.infer<typeof smtpHealthDetailsSchema>;
export type DiskHealthDetails = z.infer<typeof diskHealthDetailsSchema>;
/**
 * The volume whose figures stand for a filesystem that uploads and backup staging share: the one with the lower free
 * figure, and uploads on ties. Without a shared filesystem (or without a staging volume) it is the uploads volume.
 */
export function sharedDiskVolume(details: DiskHealthDetails): DiskHealthDetails['uploads'] {
  return details.sameFilesystem && details.backupStaging && details.backupStaging.availableBytes < details.uploads.availableBytes
    ? details.backupStaging : details.uploads;
}
export type WebhookHealthDetails = z.infer<typeof webhookHealthDetailsSchema>;
export type ChargeFailureCause = z.infer<typeof chargeFailureCauseSchema>;
export type ChargeFailureReport = z.infer<typeof chargeFailureReportSchema>;
export type ChargeRunHealthDetails = z.infer<typeof chargeRunHealthDetailsSchema>;
export type AutomaticUpdatesHealthDetails = z.infer<typeof automaticUpdatesHealthDetailsSchema>;
export type UpdateAvailableHealthDetails = z.infer<typeof updateAvailableHealthDetailsSchema>;
export type UpdateChannel = z.infer<typeof updateChannelSchema>;
export type AutoUpdateSettings = z.infer<typeof autoUpdateSettingsSchema>;
export type UpdateAutoUpdateSettingsRequest = z.infer<typeof updateAutoUpdateSettingsRequestSchema>;
export type Updater = z.infer<typeof updaterSchema>;
export type AutoUpdateOffer = z.infer<typeof autoUpdateOfferSchema>;
export type AutoUpdateRequest = z.infer<typeof autoUpdateRequestSchema>;
export type AutoUpdateRequestResult = z.infer<typeof autoUpdateRequestResultSchema>;
export type AutoUpdateRequestView = z.infer<typeof autoUpdateRequestViewSchema>;
export type AutoUpdateRequestResultView = z.infer<typeof autoUpdateRequestResultViewSchema>;
export type RequestAutoUpdateRequest = z.infer<typeof requestAutoUpdateRequestSchema>;
export type CancelAutoUpdateRequest = z.infer<typeof cancelAutoUpdateRequestSchema>;
