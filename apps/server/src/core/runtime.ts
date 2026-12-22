// SPDX-License-Identifier: AGPL-3.0-only
import { dirname } from 'node:path';
import { hkdfSync } from 'node:crypto';
import type { Context } from 'hono';
import { connectionBudget, initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { AppError } from '@plaingym/shared';
import { createApp } from './app.js';
import { clock } from './clock.js';
import type { RequestEnvironment } from './context.js';
import { configureAuditCatchup } from './ensure-caught-up.js';
import { assertMaintenanceCredentials, restoreStagingDirectory } from './maintenance-credentials.js';
import { registerModuleJobs } from './modules.js';
import { clientIp } from './rate-limit.js';
import { registerIntakeRateLimits } from './rate-limit-store.js';
import { areaContributions } from './registry-areas.js';
import { createServerRegistry, type ModuleDefinition } from './registry.js';
import { configureSecrets, parseEncryptionKey } from './secrets.js';
import { createTenantResolver, defaultHostname, listGyms, normalizeHostname, reportHostnameSnapshot, singleGymId, tenancyMode } from './tenancy.js';
import { authConfig, passwordLogin } from '../infra/auth/config.js';
import { createAuthService } from '../infra/auth/service.js';
import { configureCookies } from './cookies.js';
import { createContextTranslator, createLanguageMiddleware } from './language.js';
import { createGoogleAuthExtension, googleFromEnvironment } from '../infra/auth/google.js';
import { createAuthEmailSender } from '../infra/auth/delivery.js';
import { registerOrphanedLoginCleanup } from '../infra/auth/erased-login-cleanup.js';
import { createPasswordNoticeJobs, createPasswordNoticeQueue, createPasswordNotices } from '../infra/auth/password-notices.js';
import { sessionMiddleware } from '../infra/auth/middleware.js';
import { createEmailDeliveryJobs, SmtpEmail } from '../infra/email/index.js';
import { PostgresJobs, startJobsWorker } from '../infra/jobs/postgres.js';
import { createPortalAuthorization } from '../areas/portal/auth.permissions.js';
import { configurePortalAccess } from '../areas/portal/access.routes.js';
import { createPortalPrincipalLoader } from '../areas/members/household-users.context.js';
import { createPortalInvitationExpiryJobs, createPortalInvitationService, registerVerificationSweep } from '../areas/members/household-users.invitations.js';
import { createPortalConfirmationWidgetProvider } from '../areas/members/household-users.widget.js';
import { configureLoginMethods, configureTestInstall } from '../areas/staff/auth.bootstrap.js';
import { localTestMode } from './local-test-mode.js';
import { configureCredentialProofs, proofRetentionFromEnv } from '../areas/credentials/proofs.js';
import { configureCredentialNotices } from '../areas/credentials/reminders.jobs.js';
import { configureCredentialReview } from '../areas/credentials/review.js';
import { configureCredentialReviewNotices } from '../areas/credentials/review.jobs.js';
import { createCredentialReviewNotices } from '../areas/credentials/review.notices.js';
import { createCredentialsTileProvider } from '../areas/dashboard/credentials.js';
import { createGymSettingsAccessor, createSettingsService } from '../areas/settings/settings.js';
import { createGymKeyResolver } from '../areas/settings/gym-keys.js';
import { createDropInFee } from '../areas/settings/drop-in-fee.js';
import { configureMembers } from '../areas/members/members.routes.js';
import { guardRedaction } from '../areas/members/erasure-redaction.js';
import { createMembersService } from '../areas/members/members.js';
import { configureStaffProfiles } from '../areas/staff/profiles.routes.js';
import { createStaffInvitationService, smtpMailer } from '../areas/staff/profiles.invitations.js';
import { configureDashboard } from '../areas/dashboard/dashboard.routes.js';
import { createNotSeenRead } from '../areas/dashboard/not-seen.js';
import { configureBillingDashboard } from '../areas/dashboard/billing.routes.js';
import { createSkippedCollectionsProvider } from '../areas/dashboard/billing.js';
import { createFollowUpsDueProvider } from '../areas/dashboard/leads.js';
import { createCoverRequestsProvider } from '../areas/dashboard/cover.js';
import { configureCoverNotice, createCoverNotice } from '../areas/schedule/cover.notices.js';
import { configureImportStep } from '../areas/setup/import-step.js';
import { createSetupRoutes } from '../areas/setup/setup.routes.js';
import { configureGoLive, turnOffSwitchesForTestInstall } from '../areas/settings/go-live.js';
import { checkIntegrationsEnvironment, configureIntegrations } from '../areas/settings/integrations.js';
import { createRanksService } from '../areas/ranks/ranks.service.js';
import { configureCheckinCodes } from '../areas/members/checkin-code.routes.js';
import { createCheckinCodeService } from '../areas/members/checkin-code.js';
import { configureQrCheckin } from '../areas/kiosk/qr.routes.js';
import { configureKiosk } from '../areas/kiosk/standing/standing.routes.js';
import { configureWaivers } from '../areas/waivers/waivers.routes.js';
import { createWaiverDocumentDelivery } from '../areas/waivers/document-delivery.js';
import { configureDisplayDocuments } from '../areas/displays/documents.js';
import { configureLeaderboardPhotos } from '../areas/displays/leaderboard.photos.js';
import { documentByteLimit } from '../infra/pdf/document.js';
import { defaultBodyLimits } from './body-limit.js';
import { configureLinkPages } from '../public/links/links.routes.js';
import { configurePublicPages } from '../public/pages/pages.routes.js';
import { configureJoin } from '../public/pages/join.routes.js';
import { createPublicStaffNotices } from '../public/pages/notifications.js';
import { configurePublicStaffNotices } from '../public/pages/pages.jobs.js';
import { createBookingDelivery } from '../areas/bookings/bookings.delivery.js';
import { configureBookingJobs } from '../areas/bookings/bookings.jobs.js';
import { configureBookingRoutes } from '../areas/bookings/bookings.routes.js';
import { configurePortalBookingRoutes } from '../areas/portal/bookings.routes.js';
import { configurePortalCheckin } from '../areas/portal/checkin.routes.js';
import { configurePortalPhotos } from '../areas/portal/household.js';
import { configurePortalProgress } from '../areas/portal/progress.routes.js';
import { configurePortalBilling } from '../areas/portal/billing.routes.js';
import { configurePortalWaivers } from '../areas/portal/waivers.routes.js';
import { createSignedLinkCheckout } from '../areas/billing/signed-link-checkout.js';
import { configurePrivateBookings, createPrivateBookingService } from '../areas/privates/booking.js';
import { createPrivateCancelLinks } from '../areas/privates/cancel-link.js';
import { configurePrivateCancellation } from '../areas/privates/cancel.js';
import { configurePrivateCancelNotices, createPrivateCancelNotices } from '../areas/privates/cancel.jobs.js';
import { configurePortalPrivateBooking, createPortalPrivateBooking } from '../areas/privates/portal-booking.js';
import { configurePublicPrivates } from '../public/pages/privates.routes.js';
import { configurePortalPrivatePackSales } from '../areas/privates/portal-packs.routes.js';
import { createPrivatePackCredits } from '../areas/privates/packs.credits.js';
import { configurePrivatePackSales } from '../areas/privates/packs.routes.js';
import { createPrivatePackSalesService } from '../areas/privates/packs.sales.js';
import { createMemberPhotoJobs } from '../areas/members/members.jobs.js';
import { createSmsResolver } from '../areas/settings/sms.js';
import { createSmsPhoneDigest } from '../infra/sms/index.js';
import { createTransitionSmsNotifications } from '../areas/billing/transitions/notifications.sms.js';
import type { CheckoutReviewTransitions } from '../areas/billing/transitions/refused-checkout.js';
import { createCardExpirySms } from '../areas/billing/alerts/sms.js';
import { createSmtpResolver } from '../areas/settings/smtp.js';
import { configureSignedLinkDelivery, configureSignedLinkSmsDelivery } from '../areas/links/service.js';
import { configureCampaigns, createCampaignsService } from '../areas/links/campaigns.js';
import { configureCancellationNotice, createCancellationNotice } from '../areas/announcements/cancellation.js';
import { configureRestoreNotice, createRestoreNotice } from '../areas/announcements/restored.js';
import { configurePriceNotice, createPriceNotice } from '../areas/billing/memberships.price-notice.js';
import { configurePriceChanges, createPriceChangeService } from '../areas/billing/catalog.price-change.js';
import { configureAnnouncements, createAnnouncementsService } from '../areas/announcements/send.js';
import { createAnnouncementRecoveryJobs } from '../areas/announcements/recovery.js';
import { appAuditCatchup, startAuditCatchup } from '../areas/health/audit-catchup.steps.js';
import { registerBackupJobs } from '../areas/health/backups.jobs.js';
import { PostgresMaintenance } from '../areas/health/backups.database.js';
import { backupsConfigured, configuredBackup, loadBackupConfig } from '../areas/health/restore.config.js';
import { createUploadSweepJobs } from '../areas/health/uploads-sweep.js';
import { RestoreGate } from '../areas/health/restore.gate.js';
import { configureAuthCli } from '../cli/auth.js';
import { runCli, type CommandIO } from '../cli/index.js';
import { demoBootCheck } from '../demo/config.js';
import { createDemoRuntime } from '../demo/runtime.js';
import type { DetachOptions } from '../infra/payments/index.js';
import { createDemoPayments } from '../demo/payments.js';
import { demoWebhookMiddleware } from '../demo/webhook.js';
import { createRuntimeUploads } from '../infra/storage/runtime.js';
import { createUploadDownloadRoute } from './uploads-download.js';
import { logError } from './log.js';
import { imageOrigins } from './csp.js';
import { createKioskAuthMiddleware } from '../areas/kiosk/devices.auth.js';
import { createPinLimitWidgetProvider } from '../areas/kiosk/pin-limit.js';
import { configureHealthStatus } from '../areas/health/status.routes.js';
import { configureUpdateRoutes } from '../areas/health/updates.routes.js';
import { createGoogleClientResolver } from '../areas/settings/google-login.js';
import { createStripeHealthProvider } from '../areas/health/stripe.js';
import { createChargeRunHealthProvider, monitorChargeRunner } from '../areas/health/charge-run.js';
import { createAutoUpdateHealthProvider } from '../areas/health/auto-update.js';
import { configureChargeFailures } from '../areas/health/charge-run.routes.js';
import { configureEffectFailures } from '../areas/health/effect-failures.routes.js';
import { createSetupLinkCommand } from '../cli/setup-link.js';
import { configureRanks } from '../areas/ranks/ranks.routes.js';
import { createAttendanceQueries } from '../areas/attendance/attendance.js';
import { createImportPipeline } from '../areas/imports/pipeline.js';
import { createPipelineRoutes } from '../areas/imports/pipeline.routes.js';
import { createPipelineJobs } from '../areas/imports/pipeline.jobs.js';
import { createExportService } from '../areas/imports/export.js';
import { createExportRoutes } from '../areas/imports/export.routes.js';
import { createExportJobs } from '../areas/imports/export.jobs.js';
import { createImportRetention, createImportRetentionJobs } from '../areas/imports/retention.js';
import { createPaymentsResolver } from '../areas/setup/stripe-step.js';
import { createStripeEndpointCheck, createStripeEndpointDisabled } from '../areas/setup/stripe-step.endpoints.js';
import { createWebhookHealthQuery, createWebhookInbox, type PaymentsResolver } from '../areas/billing/webhooks/inbox.js';
import { configureWebhookInboxRoutes } from '../areas/billing/webhooks/inbox.routes.js';
import { configureWebhookInboxJobs } from '../areas/billing/webhooks/inbox.jobs.js';
import { configureWebhookReplay } from '../cli/replay.js';
import { composeBillingWebhooks } from '../areas/billing/webhooks/handlers/composition.js';
import { createChargeRunner } from '../areas/billing/runner/index.js';
import { configureChargeRunner, createRunnerJobs } from '../areas/billing/runner/runner.jobs.js';
import { createRestoreCheckLease } from '../areas/health/restore.billing-lease.js';
import { createMembershipService } from '../areas/billing/memberships.js';
import { configureMemberships } from '../areas/billing/memberships.routes.js';
import { createPaymentService } from '../areas/billing/payments.js';
import { configurePayments } from '../areas/billing/payments.routes.js';
import { configurePackSales } from '../areas/billing/packs/sales.handlers.js';
import { configureCreditLedger } from '../areas/billing/packs/ledger.handlers.js';
import { createCreditLedgerService } from '../areas/billing/packs/ledger.service.js';
import { createPackSalesService } from '../areas/billing/packs/sales.js';
import { configurePaymentDelivery, createLapsedRefundJobs } from '../areas/billing/payments.jobs.js';
import { createCustomerCardImportJobs } from '../areas/billing/customer-card-import.js';
import { createBillingAlerts, createDisputeAlertProvider, sendAlertJob, sendCardSmsJob } from '../areas/billing/alerts/index.js';
import { configureBillingAlerts } from '../areas/billing/alerts/alerts.jobs.js';
import { createCheckoutDebitReviewProvider } from '../areas/billing/alerts/checkout-debits.js';
import { createAccountService } from '../infra/auth/accounts.js';
import { configureStaffAuth } from '../areas/staff/auth.routes.js';
import { configureAccount } from '../areas/staff/auth.account.js';
import { createEmailChangeService } from '../infra/auth/email-change.js';
import type { JobRecovery, Jobs } from '../infra/jobs/index.js';
import { createGymJobPolicy } from './tenancy-jobs.js';
import { createOperatorApi } from '../areas/operator/operator.js';
import { createHostnameCheck } from '../areas/operator/hostname-check.js';
import { createSuspendedNotice } from '../areas/operator/suspended-notice.js';
import { createGymDeleteService } from '../areas/settings/gym-delete.js';
import { createOwnerService } from '../areas/staff/auth.owner.js';
import { createGymService } from '../cli/gyms.js';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
/** The install's public origin: `PUBLIC_ORIGIN`, else `https://` + `GYM_HOSTNAME` (as Caddy serves it). */
export function publicOrigin(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.PUBLIC_ORIGIN || (env.GYM_HOSTNAME ? `https://${env.GYM_HOSTNAME}` : undefined);
  if (!value) return undefined;
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.username) throw new Error('Invalid PUBLIC_ORIGIN');
  return url.origin;
}

/** The app pool size: `DATABASE_POOL_MAX`, else the budgeted default that fits the shipped Postgres. */
export function poolSize(env: NodeJS.ProcessEnv): number {
  if (!env.DATABASE_POOL_MAX) return connectionBudget.application;
  const value = Number(env.DATABASE_POOL_MAX);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) throw new Error('DATABASE_POOL_MAX must be an integer from 1 to 100');
  return value;
}
/** The app's flood limit per gym and client address each minute: `RATE_LIMIT_PER_MINUTE`, else the limiter's default. */
export function floodLimit(env: NodeJS.ProcessEnv): number | undefined {
  if (!env.RATE_LIMIT_PER_MINUTE) return undefined;
  const value = Number(env.RATE_LIMIT_PER_MINUTE);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100_000) throw new Error('RATE_LIMIT_PER_MINUTE must be an integer from 1 to 100000');
  return value;
}
/** Shared setup for the server and the database-backed CLI commands. */
async function prepare(env: NodeJS.ProcessEnv) {
  // Before any job, request or command that catches its gym up.
  configureAuditCatchup(appAuditCatchup);
  const demo = demoBootCheck(env);
  const key = parseEncryptionKey(required(env, 'APP_ENCRYPTION_KEY'));
  const mode = tenancyMode(env.TENANCY ?? 'single');
  // Multi-gym installs read only row-bound `v2` secrets, in the server and in `gym-app` commands alike, and their
  // rewrite after migrations opens no `v1` value.
  configureSecrets({ acceptV1: mode !== 'multi' });
  const config = demo.enabled ? authConfig({ ...env, AUTH_PASSWORD_LOGIN: 'off' }, true) : authConfig(env);
  const install = publicOrigin(env) ?? (demo.enabled ? `https://${demo.domain}` : undefined);
  if (mode === 'single' && !install) throw new Error('Set GYM_HOSTNAME or PUBLIC_ORIGIN');
  // Both Google variables or neither: a malformed pair does not stop boot. The app starts without the install's client and
  // logs the variable and the reason once, and Health and Settings show it. Demo mode ignores them.
  googleFromEnvironment(env);
  // An unknown GYM_INTEGRATIONS value stops boot here, before the database opens.
  checkIntegrationsEnvironment(mode, env);
  await initializeDatabase(required(env, 'DATABASE_URL'), poolSize(env));
  const smtp = demo.enabled ? undefined : createSmtpResolver({ key, env });
  configureAuthCli({ resolveGymId: () => singleGymId(), smtpConfigured: (gymId) => smtp ? smtp.configured(gymId) : Promise.resolve(true) });
  return { key, mode, config, install, smtp };
}
/** Stripe events for each gym, verified by that gym's own Stripe settings; the CLI replays through the same inbox. */
function webhookInbox(paymentsFor: PaymentsResolver, jobs: Jobs & JobRecovery) {
  const inbox = createWebhookInbox({ paymentsFor, jobs, recovery: jobs, gymSettings: createGymSettingsAccessor(), clock });
  configureWebhookReplay(inbox);
  return inbox;
}

/** Feature modules come from the entry point: core never imports module code. */
export interface RuntimeModules {
  readonly modules?: readonly ModuleDefinition[];
  /** Gives the modules the runtime's services before the routes mount. */
  readonly configureModules?: (services: { uploadsFor: ReturnType<typeof createRuntimeUploads>['forGym'];
    origin: (context: Context<RequestEnvironment>) => string; clock: typeof clock }) => void;
}
export interface Runtime {
  readonly app: ReturnType<typeof createApp>;
  readonly uploadsFor: ReturnType<typeof createRuntimeUploads>['forGym'];
  stop(): Promise<void>;
}
export async function startRuntime(env: NodeJS.ProcessEnv = process.env, composition: RuntimeModules = {}): Promise<Runtime> {
  // Only the server refuses the maintenance role in multi mode: `gym-app migrate` is the step that needs it.
  assertMaintenanceCredentials(env);
  // Read once at start, before the database opens: a bad CREDENTIAL_PROOF_RETENTION stops the start. A test install
  // (LOCAL_TEST_MODE=true) says so on every shell, refuses live Stripe keys and keeps the go-live switches off.
  const proofRetention = proofRetentionFromEnv(env), testInstall = localTestMode(env);
  const { key, mode, config: initialConfig, install, smtp } = await prepare(env);
  // Caddy is the only peer that can reach the app in the Compose deployment.
  const trustedProxy = env.TRUST_PROXY === 'true' ? () => true : undefined;
  // Behind Cloudflare's proxy, the client comes from CF-Connecting-IP, but only on requests Caddy forwarded from
  // Cloudflare's published ranges (core/rate-limit.ts, clientIp).
  const proxyTrust = { ...(trustedProxy ? { trustedProxy } : {}), ...(env.TRUST_CLOUDFLARE === 'true' ? { cloudflare: true } : {}) };
  const limit = floodLimit(env);
  const originFor = (context: Context<RequestEnvironment>): string => {
    if (mode === 'single') return install!;
    // In multi mode the tenant resolver has already matched this hostname to the gym.
    const hostname = normalizeHostname(context.req.header('host') ?? '');
    if (!hostname) throw new AppError('not_found', 'Gym not found');
    return `https://${hostname}`;
  };
  async function gymOrigin(gymId: string): Promise<string> {
    if (mode === 'single') return install!;
    const hostname = await defaultHostname(gymId);
    if (!hostname) throw new AppError('unavailable', 'The gym has no default hostname');
    return `https://${hostname}`;
  }

  const uploads = createRuntimeUploads(env, key, gymOrigin);
  const demo = await createDemoRuntime({ env, installOrigin: install ?? '', removeUploads: uploads.removeGym,
    clientIp: proxyTrust });
  const config = demo?.authConfig ?? initialConfig;
  // Production serves only HTTPS, so the app's own cookies take the `__Host-` prefix there, as Better Auth's do.
  configureCookies({ hostPrefix: config.production });
  const smtpConfigured = (gymId: string) => demo ? Promise.resolve(true) : smtp!.configured(gymId);
  // The install's GOOGLE_* variables win; otherwise a single-gym owner's stored client. Each Google request and the login methods look it up.
  const googleClients = createGoogleClientResolver({ key, env, tenancy: mode });
  configureLoginMethods(async (gymId) => {
    const configured = await smtpConfigured(gymId);
    return { password: passwordLogin(config, configured), magicLink: configured, ...(await googleClients.credentials(gymId) ? { google: true } : {}) };
  });
  configureTestInstall(testInstall);
  // `t` answers in the language current where a sender renders: its reader's inside `withLocale`, else the request's.
  const settings = createGymSettingsAccessor(), gymSettings = createSettingsService(), t = createContextTranslator();
  // Member-facing mail goes through the gym's SMTP (or the demo outbox), with links on the gym's own origin.
  async function gymMail(gymId: string) {
    const [origin, mail, details] = await Promise.all([gymOrigin(gymId), demo ? Promise.resolve(null) : smtp!.config(gymId), gymSettings.get(gymId)]);
    if (!demo && !mail) throw new AppError('unavailable', 'Email is not configured for this gym');
    return { origin, email: demo ? demo.emailFor(gymId) : new SmtpEmail(mail!), t, gymName: details.name,
      memberEmailsEnabled: details.memberEmailsEnabled };
  }
  configureSignedLinkDelivery({ async prepare(gymId) {
    return { gymId, ...await gymMail(gymId) };
  } });

  // Restore state and activity leases live beside the staging directory, as in the maintenance CLI (single mode only).
  const restoreStaging = restoreStagingDirectory(env);
  const gate = restoreStaging ? new RestoreGate(dirname(restoreStaging)) : undefined;
  // The server's catch-up, in place of the commands': a restore waits for the running page only, and `stop` ends the runs.
  const auditCatchup = startAuditCatchup(gate ? page => gate.activity(page) : undefined);
  configureAuditCatchup(auditCatchup.catchup);
  const queue = new PostgresJobs({ clock, listGyms: demo ? () => demo.pool.listEligibleGyms() : listGyms,
    // A gym that isn't active (suspended or deleting) keeps its due jobs pending in every mode; the demo pool's own
    // rules apply on top.
    eligibleGym: createGymJobPolicy(demo ? { eligibleGym: (gymId, readGym) => demo.pool.jobPolicy(gymId, readGym) } : {}),
    retention: { keep: [sendAlertJob, sendCardSmsJob] } });
  // Expired magic links and staff invitations are swept by one install job an hour, in either tenancy mode.
  const verificationSweep = registerVerificationSweep(queue, clock);
  // The login removals a deleted gym's erasures left unfinished.
  registerOrphanedLoginCleanup(queue);
  // A one-time notice about a login's password is queued with the change it is about (`auth.password_notice`, below).
  const passwordNotices = createPasswordNoticeQueue(queue);
  const auth = createAuthService({ config, sendMagicLink: demo?.sendMagicLink ?? createAuthEmailSender((gymId) => smtp!.config(gymId)),
    google: createGoogleAuthExtension({ credentials: googleClients.credentials }), passwordNotices });
  // The public forms' named limits are counted in the database, so every process shares one window; each process remembers
  // the budgets it saw refused, and one job an hour removes expired counters.
  const intakeLimits = registerIntakeRateLimits(queue, clock);
  // The member SMS switch needs a saved, readable provider; a sandbox's outbox stands in for one.
  const smsResolver = createSmsResolver({ key, tenancy: mode, demo: Boolean(demo), clock });
  // Class and billing texts key their sends on a keyed digest of the phone, never the number itself.
  const phoneDigest = createSmsPhoneDigest(config.secret);
  // Billing texts need only the gym's own origin, not its SMTP settings.
  const smsPrepare = async (gymId: string) => ({ origin: await gymOrigin(gymId), t });
  // Texted links (a staff send, a card re-collection campaign) need the same, and never wait on SMTP or the member email switch.
  const linkSmsDelivery = { async prepare(gymId: string) { return { gymId, ...await smsPrepare(gymId), resolver: smsResolver }; } };
  configureSignedLinkSmsDelivery(linkSmsDelivery);
  const bookingDelivery = createBookingDelivery({ jobs: queue, settings, clock, sms: { resolver: smsResolver, phoneDigest },
    mailer: async gymId => demo ? demo.emailFor(gymId) : smtpMailer(smtp!)(gymId) });
  configureBookingJobs(bookingDelivery);
  configureBookingRoutes(bookingDelivery);
  configurePortalBookingRoutes(bookingDelivery);
  const accounts = createAccountService(config, undefined, passwordNotices);
  // The operator API exists only in a multi-gym install with `OPERATOR_API_TOKEN` set; a token it refuses stops the
  // start. A gym it creates sends its first owner's sign-in link as `gym-app gyms create` does.
  const createOwner = createOwnerService({ accounts, clock, async sendMagicLink({ gymId, email, origin }) {
    if (!await smtpConfigured(gymId)) throw new AppError('unavailable', 'Owner email delivery requires SMTP');
    await auth.bind({ gymId, origin, clientIp: '127.0.0.1', smtpConfigured: true }).sendLoginLink(email);
  } });
  const operatorApi = createOperatorApi({ mode, token: env.OPERATOR_API_TOKEN ?? '', clientIp: proxyTrust, clock,
    createGym: createGymService({ mode, demo: Boolean(demo), key, clock, provisionOwner: createOwner }),
    gymDelete: createGymDeleteService({ clock, removeUploads: uploads.removeGym }) });
  configureStaffAuth({ accounts, config, smtpConfigured });
  // A login changes its own sign-in email through a link sent to the new address, in the gym's own mail and origin,
  // and its own password where password sign-in is on.
  configureAccount({ service: createEmailChangeService({ config }), smtpConfigured, mail: gymMail, accounts, config });
  // Webhooks and restore reconciliation publish a recorded dispute's alert through the same service as the hourly scan.
  const alerts = createBillingAlerts({ jobs: queue, settings: createGymSettingsAccessor(), accounts, clock, prepare: gymMail,
    sms: createCardExpirySms({ settings: createGymSettingsAccessor(), resolver: smsResolver, prepare: smsPrepare, clock }) });
  configureBillingAlerts(alerts);
  // Ranks read attendance through the frozen interface; imports and exports need storage and the queue.
  const attendance = createAttendanceQueries({ clock });
  const criteria = configureRanks({ attendance, clock });
  const ranks = createRanksService({ clock, criteria });
  // The dashboard is configured after the payment service exists (below); portal progress reads through the same services.
  configurePortalProgress({ ranks, attendance });
  // Staff invitations use the gym's SMTP (or the demo outbox); photos use the gym's file storage.
  configureStaffProfiles({ tenancy: mode, invitations: createStaffInvitationService({ config, smtpConfigured,
    mailer: demo ? demo.emailFor : smtpMailer(smtp!), passwordNotices }), uploadsFor: uploads.forGym, origin: originFor });
  // Passwordless claims prove the address with a login link that returns to the portal claim page.
  const portalInvitations = createPortalInvitationService({ config, smtpConfigured,
    mailer: demo ? demo.emailFor : smtpMailer(smtp!), passwordNotices,
    loginLink: async ({ gymId, email, claim }) =>
      auth.bind({ gymId, origin: await gymOrigin(gymId), clientIp: '127.0.0.1', smtpConfigured: true }).sendLoginLink(email, claim) });
  configurePortalAccess({ service: portalInvitations, origin: originFor });
  const gymKey = createGymKeyResolver({ key });
  configureKiosk({ pinSecret: gymKey, uploadsFor: uploads.forGym, clock });
  configureCheckinCodes({ gymKey, clock });
  const checkinCodes = createCheckinCodeService({ gymKey, clock });
  configureQrCheckin({ codes: checkinCodes, uploadsFor: uploads.forGym, clock });
  configurePortalCheckin(checkinCodes);
  // Signature images and rendered waiver PDFs use the gym's file storage.
  const documentDelivery = createWaiverDocumentDelivery({
    uploadsFor: uploads.forGym, originFor: gymOrigin, clock,
    key: new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), 'plaingym waiver documents v1', 32)),
  });
  const waivers = configureWaivers({ uploadsFor: uploads.forGym, clock, documentDelivery });
  configurePortalWaivers(waivers);
  // Gym documents' PDFs and images use the same storage; without it only text documents work.
  configureDisplayDocuments({ uploadsFor: uploads.forGym, clock });
  // The leaderboard's member photos are read from it too; without it the board shows initials only.
  configureLeaderboardPhotos({ uploadsFor: uploads.forGym });
  // Credential proof files (a card or certificate photo or PDF) use it too, with the install's retention setting.
  configureCredentialProofs({ uploadsFor: uploads.forGym, retention: proofRetention });
  // Trial and drop-in staff notices are queued after the intake commits and sent to owners and admins by a job.
  const publicNotices = createPublicStaffNotices({ jobs: queue, accounts, clock,
    // Ordinary installs can accept intake before SMTP is configured (the notice is then skipped); demos use the outbox.
    prepare: async gymId => (!demo && !await smtpConfigured(gymId)) ? null : gymMail(gymId) });
  configurePublicStaffNotices(publicNotices);
  // A cancelled private lesson emails the booker and the instructor from its own job; without SMTP neither is sent.
  configurePrivateCancelNotices(createPrivateCancelNotices({ accounts, clock,
    prepare: async gymId => (!demo && !await smtpConfigured(gymId)) ? null : gymMail(gymId) }));
  // A class cover request emails the gym's other staff, and a cover emails the coach who asked; the cover change queues the
  // job in its own transaction. Without SMTP neither is sent.
  configureCoverNotice(createCoverNotice({ jobs: queue, accounts, clock,
    prepare: async gymId => (!demo && !await smtpConfigured(gymId)) ? null : gymMail(gymId) }));
  // Credential expiry reminders and the weekly staff digest, each off until the gym turns it on; without SMTP neither is sent.
  configureCredentialNotices({ jobs: queue, settings, accounts, clock,
    prepare: async gymId => (!demo && !await smtpConfigured(gymId)) ? null : gymMail(gymId) });
  // Approving or rejecting a holder's submission queues the holder's notice in the same transaction; a job sends it
  // through the gym's SMTP (or the demo outbox), skipped when the gym has none.
  configureCredentialReview({ jobs: queue });
  configureCredentialReviewNotices(createCredentialReviewNotices({ clock, settings,
    mailer: async gymId => demo ? demo.emailFor(gymId) : smtpMailer(smtp!)(gymId), staffEmail: (gymId, userId) => accounts.userEmail(gymId, userId) }));
  // The public drop-in page shows the price of the charge type the gym chose in settings. The private lesson page uses
  // the same admission and waivers.
  const publicPages = configurePublicPages({ clock, waivers, uploadsFor: uploads.forGym, notifyStaff: publicNotices.publish,
    dropInFeeFor: createDropInFee() });
  // Normal installs use stored gym credentials (test-mode keys only on a test install); sandboxes resolve the shared test account.
  const paymentsFor = demo?.payments.paymentsFor ?? createPaymentsResolver({ key, clock, testOnly: testInstall });
  const importPipeline = createImportPipeline({ uploadsFor: uploads.forGym, jobs: queue, clock, paymentsFor });
  const exportService = createExportService({ uploadsFor: uploads.forGym, jobs: queue, clock });
  // Setup step 8 finishes with a committed run from this pipeline.
  configureImportStep({ imports: importPipeline, clock });
  const restoreCheckLease = createRestoreCheckLease(() => env.DATABASE_URL);
  configureGoLive({ clock, smtpConfigured, restoreCheckLease, testInstall, smsConfigured: gymId => smsResolver.configured(gymId),
    smsStatus: gymId => smsResolver.status(gymId), paymentsConfigured: async gymId => Boolean(await paymentsFor(gymId)) });
  // A test install turns off go-live switches already on before the app serves or a job runs, so nothing is charged or
  // sent first; a failure stops the start. A closed restore gate leaves the database alone: a restore ends with every
  // switch off.
  if (testInstall && !demo) {
    const turnOff = () => turnOffSwitchesForTestInstall({ clock });
    if (!gate) await turnOff();
    else if (!await gate.isClosed()) await gate.activity(turnOff);
  }
  // Settings → Integrations (Email, SMS, Payments and Backups) reuses the setup steps' services with the runtime's key, auth rules and gym origins.
  // A confirmed backup change queues one snapshot through the backup job registered below (installs that take snapshots).
  // A completed Checkout the app can't record is told to staff through the billing transitions, which are built below
  // (after the services that need this); each call reaches them only once a request or job runs.
  const checkoutReview: Pick<CheckoutReviewTransitions, 'refuseCheckout'> = {
    refuseCheckout: (context, request) => billing.transitions.refuseCheckout(context, request) };
  configureIntegrations({ key, env, config, origin: gymOrigin, hasPassword: (userId) => accounts.hasPassword(userId), sandbox: Boolean(demo), clock,
    transitions: checkoutReview,
    ...(gate && env.MAINTENANCE_DATABASE_URL ? { requestSnapshot: async (change: string) => { await queue.enqueueSystem('health.backup', { kind: 'manual' },
      { timezone: 'UTC', runAt: clock.now(), idempotencyKey: 'snapshot:' + change, maxAttempts: 3 }); } } : {}) });
  configureUpdateRoutes({ env });
  configureHealthStatus({ env, providers: [
    // Demo gyms share one test account, and the showcase and waiting copies get no webhooks, so silence there means nothing.
    createStripeHealthProvider({ webhooks: createWebhookHealthQuery(), configured: async gymId => Boolean(await paymentsFor(gymId)),
      silenceCheck: demo ? async () => false : undefined,
      endpointDisabled: demo ? undefined : createStripeEndpointDisabled({ key, origin: gymOrigin, testOnly: testInstall }) }),
    createChargeRunHealthProvider({ settings }),
    createAutoUpdateHealthProvider({ env }),
  ] });
  async function requirePayments(gymId: string) {
    const provider = await paymentsFor(gymId);
    if (!provider) throw new AppError('unavailable', 'Stripe is not configured for this gym');
    return provider;
  }
  configureCampaigns(createCampaignsService({ jobs: queue, clock, paymentsFor: requirePayments,
    delivery: { prepare: async gymId => ({ gymId, ...await gymMail(gymId) }) },
    smsDelivery: linkSmsDelivery, smsPhoneDigest: phoneDigest }));
  // Announcements send through the gym's SMTP (or the demo outbox, which needs no resolver) to the members it selects.
  configureAnnouncements(createAnnouncementsService({ jobs: queue, clock, smtp: smtp ?? { configured: async () => true },
    mailer: async gymId => {
      if (demo) return demo.emailFor(gymId);
      const email = await smtpMailer(smtp!)(gymId);
      if (!email) throw new AppError('unavailable', 'Email is not configured for this gym');
      return email;
    }, origin: gymOrigin, demoMode: Boolean(demo), sms: { resolver: smsResolver, phoneDigest },
    ...(demo ? { demoEmailFor: demo.emailFor } : {}),
    async senderEmail(gymId, userId) {
      const email = await accounts.userEmail(gymId, userId);
      if (!email) throw new AppError('forbidden', 'Announcement sender has no login email');
      return email;
    } }));
  // Cancelling a session with the notice option queues one job that emails its booked and waitlisted members.
  configureCancellationNotice(createCancellationNotice({ jobs: queue, clock, origin: gymOrigin, demoMode: Boolean(demo),
    sms: { resolver: smsResolver, phoneDigest },
    mailer: async gymId => demo ? demo.emailFor(gymId) : smtpMailer(smtp!)(gymId),
    ...(demo ? { demoEmailFor: demo.emailFor } : {}) }));
  // Restoring a cancelled session with the notice option queues one job that tells the members whose places came back.
  configureRestoreNotice(createRestoreNotice({ jobs: queue, clock, origin: gymOrigin, demoMode: Boolean(demo),
    sms: { resolver: smsResolver, phoneDigest },
    mailer: async gymId => demo ? demo.emailFor(gymId) : smtpMailer(smtp!)(gymId),
    ...(demo ? { demoEmailFor: demo.emailFor } : {}) }));
  // The price change notice job emails a household's payer about a scheduled plan price change.
  configurePriceNotice(createPriceNotice({ clock, demoMode: Boolean(demo),
    mailer: async gymId => demo ? demo.emailFor(gymId) : smtpMailer(smtp!)(gymId),
    ...(demo ? { demoEmailFor: demo.emailFor } : {}) }));
  // The plan price change routes schedule each membership's new price and enqueue that notice job per household.
  configurePriceChanges(createPriceChangeService({ jobs: queue, clock, smtp: { configured: smtpConfigured } }));
  const inbox = webhookInbox(paymentsFor, queue);
  configureWebhookInboxRoutes(inbox);
  configureWebhookInboxJobs(inbox);
  // Webhook handlers apply payment outcomes through the one invoice transition service, whose effects
  // (receipts, dunning, membership activation, staff notices) run as jobs. Before the worker starts.
  const checkout = createSignedLinkCheckout({ paymentsFor: requirePayments, originFor: gymOrigin, clock, transitions: checkoutReview });
  // Join keeps its own membership service: the runtime's assignment callback would invoice sign-up fees separately.
  const join = configureJoin({ clock, waivers, checkout, uploadsFor: uploads.forGym, paymentsConfigured: async gymId => Boolean(await paymentsFor(gymId)),
    paymentsFor, invitations: portalInvitations, accounts, jobs: queue, ...(demo ? { testCardHint: demo.joinTestCardHint } : {}),
    key: new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), 'plaingym public join v1', 32)),
    promotionNotices: bookingDelivery });
  demo?.service.setJoinReadiness(join);
  const privatePackCredits = createPrivatePackCredits({ clock, settings });
  const billing = composeBillingWebhooks({ inbox, jobs: queue, recovery: queue, settings, paymentsFor, clock, prepare: gymMail, disputeAlerts: alerts,
    // A paid invoice that activates a membership or grants credits queues the notices of the waitlist places it fills.
    promotionNotices: bookingDelivery,
    sms: createTransitionSmsNotifications({ settings, resolver: smsResolver, prepare: smsPrepare, clock }),
    async afterCheckoutRecorded(gymId, linkId, sessionId) {
      try { await checkout.complete(gymId, linkId, sessionId); }
      // Revoked/expired links refuse completion without retrying an already-recorded card or payment.
      catch (error) { if (!(error instanceof AppError && error.code === 'not_found')) throw error; }
      // A paid join activates its people and sends the portal sign-in link once.
      await join.afterCheckout(gymId, linkId);
      // A private lesson payment that arrived after its time was released is told to the booker once.
      await privateBookings.afterCheckout(gymId, linkId);
    },
    // A join also completes when staff record cash or a check, or a later pay link settles its invoice. A private
    // lesson pack grants its credits and a held private lesson is confirmed the same way. Each hook is idempotent and
    // runs even when another fails; the first failure then retries the effect.
    async afterInvoicePaid(gymId, invoiceId) {
      const failures: unknown[] = [];
      for (const hook of [() => join.afterInvoicePaid(gymId, invoiceId), () => privatePackCredits.grant(gymId, invoiceId),
        () => privateBookings.afterInvoicePaid(gymId, invoiceId)]) {
        try { await hook(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw failures[0];
    },
    staffRecipients: (gymId) => accounts.staffRecipients(gymId, ['owner', 'admin']) });
  // Without a Stripe key the daily run holds no overdue invoice: every household pays at the gym.
  const runner = createChargeRunner({ settings, transitions: billing.transitions,
    jobs: queue, payments: requirePayments, clock, disputeAlerts: alerts,
    paymentsConfigured: async gymId => Boolean(await paymentsFor(gymId)) });
  billing.attachRetry(runner.retry);
  // Only daily is monitored. Retry, assignment callbacks and staff collection keep the original runner.
  const monitored = monitorChargeRunner(runner, { clock, settings });
  configureChargeRunner(monitored);
  const restoreJob = createRunnerJobs(() => monitored, settings, restoreCheckLease).find(job => job.id === 'billing.runner.restore')!;
  // The charge-run tile lists and dismisses the reports of the same runner the worker runs.
  configureChargeFailures(monitored);
  configureEffectFailures(billing.effects);
  const memberships = createMembershipService({ clock, settings, onAssigned: runner.onAssigned, promotionNotices: bookingDelivery });
  configureMemberships(memberships, { assigned: runner.collectAssigned });
  // Staff credit adjustments, like member status changes below, can make a member bookable again.
  configureCreditLedger(createCreditLedgerService({ clock, promotionNotices: bookingDelivery }));
  const detachCard = async (gymId: string, id: string, options?: DetachOptions) => (await requirePayments(gymId)).detachPaymentMethod(id, options);
  const payments = createPaymentService({ settings, clock, jobs: queue, recovery: queue, paymentsFor,
    transitions: billing.transitions, runner, detachCard });
  configurePayments(payments);
  // Household PINs use the gym's random key; member photos use the gym's file storage. Erasure
  // detaches a household's revoked cards through the same callback and durable job as card removal, and
  // redacts the erased household's Stripe customer (name and email) with its own retrying job. The guard skips a
  // customer a household of the gym links again and audits each redaction. A held invoice's stored Checkout is
  // expired through the payment service.
  configureMembers({ pinSecret: gymKey, billingEmailSecret: config.secret, uploadsFor: uploads.forGym, clock, detachCard, jobs: queue,
    promotionNotices: bookingDelivery,
    redactCustomer: guardRedaction(async (gymId, customerId) => (await requirePayments(gymId)).redactCustomer(customerId), { clock }),
    clearBillingEmail: async (gymId, customerId, options) => (await requirePayments(gymId)).clearCustomerEmail(customerId, options),
    releaseCheckout: (gymId, invoiceId, sessionId) => payments.releaseStoredCheckout({ gymId, actor: { kind: 'system' } }, invoiceId, sessionId) });
  // Photos a login sets from the portal go to the same storage as the staff upload.
  configurePortalPhotos({ uploadsFor: uploads.forGym });
  // A zero-total pack sale settles at once through the publishing transitions, so its credits are granted without waiting for the hourly sweep.
  configurePackSales(createPackSalesService({ clock, settings, transitions: billing.transitions }));
  const privatePackSales = createPrivatePackSalesService({ clock, settings, transitions: billing.transitions });
  configurePrivatePackSales(privatePackSales);
  configurePortalPrivatePackSales(privatePackSales);
  // Cancelling a private lesson (the routes, its jobs and member erasure) queues refunds, voids and notices.
  configurePrivateCancellation({ jobs: queue, payments });
  // Private lesson booking is one service for the staff routes and its jobs. A hold's invoice is voided through the payment
  // service, and a visitor's confirmation carries a cancel link signed with the install's key.
  const privateCancelLinks = createPrivateCancelLinks(new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), 'plaingym private lesson cancel v1', 32)));
  const privatePaymentsConfigured = async (gymId: string) => Boolean(await paymentsFor(gymId));
  const privateBookings = createPrivateBookingService({ jobs: queue, clock, settings, checkout, payments,
    paymentsConfigured: privatePaymentsConfigured, transitions: billing.transitions, accounts,
    // Without SMTP a booking sends no email; demos use the outbox.
    mail: async gymId => (!demo && !await smtpConfigured(gymId)) ? null : gymMail(gymId),
    cancelLinks: privateCancelLinks });
  configurePrivateBookings(privateBookings);
  // The member portal and the public page `/privates` book through that service and are told whether the gym has payment
  // keys. The page checks a cancel link with the signer the confirmation used.
  configurePortalPrivateBooking(createPortalPrivateBooking({ clock, paymentsConfigured: privatePaymentsConfigured }));
  configurePublicPrivates({ clock, pages: publicPages, cancelLinks: privateCancelLinks, paymentsConfigured: privatePaymentsConfigured, key });
  configureBillingDashboard({ settings });
  // The dashboard reads the same services as portal progress, with the ranks criteria registry and clock.
  configureDashboard({ members: createMembersService({ clock }), ranks, notSeen: createNotSeenRead() }, [
    createDisputeAlertProvider(), createCheckoutDebitReviewProvider(), createPinLimitWidgetProvider(),
    createPortalConfirmationWidgetProvider(),
    createSkippedCollectionsProvider({ settings, paymentsConfigured: async gymId => Boolean(await paymentsFor(gymId)) }),
    createFollowUpsDueProvider({ settings }), createCoverRequestsProvider({ settings }), createCredentialsTileProvider({ settings })]);
  configurePaymentDelivery({ notifications: billing.notifications, detachCard,
    adoptCustomer: async (gymId, customerId) => (await requirePayments(gymId)).adoptCustomer(customerId) });
  // Portal billing seals its Checkout return into the signed-link receipt cookie, so both share one key.
  const receiptKey = new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), 'plaingym signed-link receipts v1', 32));
  configureLinkPages({ waivers, portalInvitations, checkout, receiptKey });
  configurePortalBilling({ checkout, receiptKey, uploadsFor: uploads.forGym });
  // Setup takes the runtime's key, origin and environment; the registry's unconfigured copies are replaced.
  const setupRoutes = install ? createSetupRoutes({ config: { key, origin: install, env } }) : [];
  const replaced = new Set(setupRoutes.map(r => r.id));
  composition.configureModules?.({ uploadsFor: uploads.forGym, origin: originFor, clock });
  const contributions = { ...areaContributions, modules: composition.modules ?? [],
    routes: [...(areaContributions.routes ?? []).filter(r => !replaced.has(r.id)), ...setupRoutes,
      ...createPipelineRoutes(importPipeline), ...createExportRoutes(exportService),
      createUploadDownloadRoute({ uploadsFor: uploads.forGym, origin: originFor })],
    jobs: [...(areaContributions.jobs ?? []).filter(job => job.id !== restoreJob.id), restoreJob,
      ...createPipelineJobs(importPipeline), ...createExportJobs(exportService), ...createMemberPhotoJobs(uploads.forGym),
      // Staff can set a new password only where the gym has password sign-in, which the notices say.
      ...createPasswordNoticeJobs(createPasswordNotices({ mail: gymMail, smtpConfigured,
        passwordLogin: async (gymId) => config.tenancy === 'single' && passwordLogin(config, await smtpConfigured(gymId)) })),
      ...createPortalInvitationExpiryJobs(), ...createEmailDeliveryJobs(), ...createAnnouncementRecoveryJobs({ jobs: queue, clock }),
      // Default lane: the per-gym cap of 1 keeps this sweep apart from the duplicate-refund workers.
      ...createLapsedRefundJobs({ clock, transitions: billing.transitions, payments: requirePayments }),
      // Batch lane: a household's card import runs in chunks beside the gym's other jobs.
      ...createCustomerCardImportJobs({ clock, jobs: queue, paymentsFor }),
      ...createImportRetentionJobs(createImportRetention({ uploadsFor: uploads.forGym, clock })),
      ...createUploadSweepJobs({ uploadsFor: uploads.forGym, backupsConfigured: () => mode === 'multi' ? Promise.resolve(false) : backupsConfigured(key),
        ...(env.MAINTENANCE_DATABASE_URL ? { locked: (action) => new PostgresMaintenance(env.MAINTENANCE_DATABASE_URL!).locked(action) } : {}) })] };
  const session = sessionMiddleware({ auth, smtpConfigured,
    principal: (userId, context, bound) => createPortalPrincipalLoader()(context.get('context').gym.gymId, userId, bound),
    resolve: (context) => {
    const address = clientIp(context, proxyTrust);
    return { gymId: context.get('context').gym.gymId, origin: originFor(context), clientIp: address === 'unknown' ? '0.0.0.0' : address };
  } });
  // Photos load from the uploads bucket's signed URLs when S3 is configured. A host the policy can't name (such as a
  // Compose service with an underscore) is left out of the enforced policy and logged rather than refusing to start: a
  // browser can't reach such a host anyway, so leaving it out blocks no photo that would have loaded.
  const bucketImages = (() => {
    if (!uploads.imageOrigin) return [];
    try { return imageOrigins([uploads.imageOrigin]); }
    catch (error) { logError('runtime.csp.image_origin_skipped', {}, error); return []; }
  })();
  const kioskSession = createKioskAuthMiddleware({ ...proxyTrust, session });
  const resolveGym = createTenantResolver({ mode });
  // One map, passed to the app and refilled in place: the CSP report route reads it live and never queries the database.
  const reportHostnames = new Map<string, string>();
  const app = createApp({
    contributions, clock, resolveGym, ...(demo ? { demoGuard: demo.guard } : {}), tenancy: mode, authorize: createPortalAuthorization(),
    // A waiver PDF may be up to 10 MiB; the default cap would stop it before the handler.
    bodyLimits: { ...defaultBodyLimits, routes: { ...defaultBodyLimits.routes, '/api/waivers/template-documents': documentByteLimit } },
    ...(mode === 'multi' ? { cspReportHostnames: reportHostnames } : {}),
    // Signed-link routes resolve their own bearer after normal session loading.
    session: (context, next) => /^\/api\/links\/(onboarding|pay-invoice|update-card|sign-waiver|unsubscribe)(\/|$)/.test(context.req.path)
      ? session(context, next) : kioskSession(context, next),
    language: createLanguageMiddleware(),
    origin: originFor, ...(install ? { installOrigin: install } : {}), strictTransportSecurity: env.NODE_ENV === 'production',
    rateLimit: { ...proxyTrust, ...(limit ? { limit } : {}) },
    ...(demo ? { restoreGate: demoWebhookMiddleware({ configured: Boolean(env.DEMO_STRIPE_TEST_KEY), inbox, demoGyms: demo.payments.demoGyms,
      ...(gate ? { restoreGate: gate.middleware() } : {}) }) } : gate ? { restoreGate: gate.middleware() } : {}),
    ...(operatorApi ? { operatorApi: operatorApi.middleware } : {}),
    // With or without the operator API: `gym-app gyms hostnames verify` and `gyms suspend` need no token.
    ...(mode === 'multi' ? { hostnameCheck: createHostnameCheck(), suspendedNotice: createSuspendedNotice({ mode }) } : {}),
    ...(env.SOURCE_URL ? { sourceUrl: env.SOURCE_URL } : {}),
    ...(env.SETUP_TOKEN ? { setupToken: env.SETUP_TOKEN } : {}), ...(demo ? { skipSetup: demo.skipSetup } : {}),
    ...(bucketImages.length ? { contentSecurity: { imageOrigins: bucketImages } } : {}),
  });

  registerModuleJobs(createServerRegistry(contributions), queue, createGymSettingsAccessor());
  const report = (error: unknown) => logError('jobs.error', {}, error);
  const cleanup = demo?.registerCleanup(queue);
  let demoTimer: NodeJS.Timeout | undefined;
  if (cleanup) {
    const schedule = async () => {
      if (gate) { if (!await gate.isClosed()) await gate.activity(() => cleanup.scheduleDue()); }
      else await cleanup.scheduleDue();
    };
    demoTimer = setInterval(() => { schedule().catch(report); }, 60_000);
    demoTimer.unref();
    await schedule();
  }
  let backupTimer: NodeJS.Timeout | undefined;
  if (gate && env.MAINTENANCE_DATABASE_URL) {
    const database = new PostgresMaintenance(env.MAINTENANCE_DATABASE_URL);
    const staging = env.BACKUP_STAGING_DIR!;
    // Backups exist only after the owner configures them in setup, so the service is built per run.
    const backups = registerBackupJobs(queue, { async snapshot(kind) {
      const backup = configuredBackup(await loadBackupConfig(key), database, clock, staging, uploads.forGym);
      try { return await backup.service.snapshot(kind); } finally { backup.client.destroy(); }
    } }, clock, () => gate.isClosed());
    const schedule = async () => {
      try { await loadBackupConfig(key); } catch { return; }
      await backups.scheduleDue();
    };
    // Snapshots are hourly; checking each minute keeps scheduling off the worker's poll path.
    backupTimer = setInterval(() => { schedule().catch(report); }, 60_000);
    backupTimer.unref();
    schedule().catch(report);
  }
  const sweep = async () => {
    if (gate) { if (!await gate.isClosed()) await gate.activity(async () => { await verificationSweep.scheduleDue(); await intakeLimits.scheduleDue(); }); }
    else { await verificationSweep.scheduleDue(); await intakeLimits.scheduleDue(); }
  };
  const sweepTimer = setInterval(() => { sweep().catch(report); }, 60_000);
  sweepTimer.unref();
  await sweep().catch(report);
  // The report route's hostname map (multi mode): read under a restore-gate lease, never from a report request, one
  // refresh at a time, then swapped in place with no await between clearing and refilling.
  let hostnameTimer: NodeJS.Timeout | undefined, hostnameRefresh: Promise<void> | undefined, hostnamesStopped = false;
  if (mode === 'multi') {
    const refresh = async () => {
      if (hostnamesStopped) return;
      if (gate && await gate.isClosed()) return;
      const snapshot = await (gate ? gate.activity(() => reportHostnameSnapshot()) : reportHostnameSnapshot());
      if (hostnamesStopped) return;
      reportHostnames.clear();
      for (const [hostname, gymId] of snapshot) reportHostnames.set(hostname, gymId);
    };
    const run = () => {
      hostnameRefresh ??= refresh().catch(report).finally(() => { hostnameRefresh = undefined; });
      return hostnameRefresh;
    };
    hostnameTimer = setInterval(() => { void run(); }, 60_000);
    hostnameTimer.unref();
    await run();
  }
  const worker = startJobsWorker(queue, { onError: report,
    ...(gate ? { paused: () => gate.isClosed(), around: (execute: () => Promise<void>) => gate.activity(execute) } : {}) });

  // Each gym's stored Stripe webhook endpoint is brought up to this release's events and API version. It runs in the
  // background: a Stripe outage never delays startup, and the next start or Stripe settings save checks again. Sandboxes
  // use the shared test account and register nothing.
  let stopping = false, endpointCheck: Promise<void> | undefined;
  if (!demo) {
    const check = createStripeEndpointCheck({ key, clock, gyms: () => listGyms(), origin: gymOrigin, stopped: () => stopping,
      testOnly: testInstall });
    endpointCheck = (async () => {
      if (!gate) return check.run();
      if (!await gate.isClosed()) await gate.activity(() => check.run());
    })().catch(report);
  }

  return { app, uploadsFor: uploads.forGym, async stop() {
    stopping = true;
    if (backupTimer) clearInterval(backupTimer);
    if (demoTimer) clearInterval(demoTimer);
    // A running pool refill would otherwise seed gym after gym while the worker waits for it to end.
    demo?.pool.stop();
    clearInterval(sweepTimer);
    hostnamesStopped = true;
    if (hostnameTimer) clearInterval(hostnameTimer);
    // Before the worker stops, since a job can be waiting for a catch-up run; awaited before the database closes.
    const catchupStopped = auditCatchup.stop();
    try { await worker.stop(); await catchupStopped; await endpointCheck; await hostnameRefresh; }
    finally { intakeLimits.reset(); uploads.close(); await closeDatabase(); }
  } };
}

/** `gym-app <command>`: the restore command manages its own connections; the others use the app database. */
export async function runCommandLine(args: readonly string[], io: CommandIO, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (args[0] === 'restore') return runCli(args, io);
  if (args[0] === 'setup-link') return createSetupLinkCommand(env).run(args.slice(1), io);
  // Migrating needs only the maintenance role, as in the container entrypoint.
  if (args[0] === 'migrate') return runCli(args, io);
  try {
    const { key } = await prepare(env), demo = demoBootCheck(env);
    const paymentsFor = demo.enabled ? createDemoPayments({ config: demo, clock }).paymentsFor
      : createPaymentsResolver({ key, clock, testOnly: localTestMode(env) });
    webhookInbox(paymentsFor, new PostgresJobs({ clock }));
  }
  catch (error) { io.stderr(error instanceof Error ? error.message : 'Startup failed'); return 1; }
  try { return await runCli(args, io); } finally { await closeDatabase(); }
}
