// SPDX-License-Identifier: AGPL-3.0-only
import { forSystem, gyms } from '@plaingym/db';
import { clock as defaultClock } from '../core/clock.js';
import { createContextTranslator, withLocale } from '../core/language.js';
import { sourceUrl } from '../core/source-link.js';
import { tenancyMode } from '../core/tenancy.js';
import type { ClientIpOptions } from '../core/rate-limit.js';
import { decryptSecret, parseEncryptionKey } from '../core/secrets.js';
import { authConfig } from '../infra/auth/config.js';
import { createSignInRecipientReader } from '../infra/auth/recipient-locale.js';
import { OutboxEmail } from '../infra/email/outbox.js';
import { createGymDeleteService } from '../areas/settings/gym-delete.js';
import { configureGymDeletion } from '../areas/settings/gym-delete.routes.js';
import { demoBootCheck } from './config.js';
import { createDemoService } from './service.js';
import { createDemoPool } from './pool.js';
import { demoRequestGuard } from './guard.js';
import { createDemoIdentities } from './identities.js';
import { configureDemoRoutes, disableDemoRoutes, joinTestCardHint } from './demo.routes.js';
import { registerDemoCleanup } from './demo.jobs.js';
import { runSeeds } from './seed/index.js';
import { createDemoPayments } from './payments.js';
import { renderDemoLogin } from '../emails/demo/demo.js';
import { runningVersion } from '../areas/health/version.js';

/** The release (version and commit) that stamps each seeded gym, so after an update the pool replaces older ones. */
export function demoSeedRevision(env: NodeJS.ProcessEnv): string {
  const { version, commit } = runningVersion(env);
  return `${version} ${commit}`;
}
export async function verifyDemoStoredKeys(key: Buffer, system: typeof forSystem = forSystem): Promise<void> {
  const rows = await system((tx) => tx.select({ id: gyms.id, stripe: gyms.stripeConfig }).from(gyms));
  for (const row of rows) if (row.stripe && /(?:sk|rk|pk)_live_/i.test(decryptSecret(key, { secretClass: 'stripe_config', owner: row.id }, row.stripe)))
    throw new Error('Demo mode refuses stored live Stripe keys');
}
/** Integration entry point. Call demoBootCheck before ordinary auth/payment initialization.
 * Mount only the sandbox-create registration on the install origin before tenant resolution.
 */
export async function createDemoRuntime(options: {
  env?: NodeJS.ProcessEnv; installOrigin: string; clientIp?: ClientIpOptions; removeUploads(gymId: string): Promise<void>;
}) {
  const env = options.env ?? process.env, config = demoBootCheck(env);
  if (!config.enabled) { disableDemoRoutes(options.installOrigin, tenancyMode(env.TENANCY ?? 'single')); return undefined; }
  const key = parseEncryptionKey(env.APP_ENCRYPTION_KEY ?? '');
  await verifyDemoStoredKeys(key);
  // Delivery is configured by the outbox, so this mode requires no SMTP host.
  const authentication = authConfig({ ...env, AUTH_PASSWORD_LOGIN: 'off' }, true);
  const identities = createDemoIdentities({ config, authConfig: authentication, clock: defaultClock });
  const deletion = createGymDeleteService({ clock: defaultClock, removeUploads: options.removeUploads });
  const payments = createDemoPayments({ config, clock: defaultClock });
  const service = createDemoService({ config, key, clock: defaultClock, deletion, identities, seedRevision: demoSeedRevision(env),
    seed: context => runSeeds(context, undefined, { env, clock: defaultClock, billingPaymentsFor: payments.forSeed }) });
  const pool = createDemoPool({ config, service, key, clock: defaultClock });
  configureDemoRoutes(service, { pool, installOrigin: options.installOrigin, sourceUrl: sourceUrl(env.SOURCE_URL),
    ...(options.clientIp ? { clientIp: options.clientIp } : {}) });
  configureGymDeletion(deletion);
  const t = createContextTranslator(), recipientFor = createSignInRecipientReader();
  const emailFor = (gymId: string) => new OutboxEmail(gymId, defaultClock);
  return { service, pool, guard: demoRequestGuard(pool), payments, joinTestCardHint: joinTestCardHint(service, t), registerCleanup: (queue: Parameters<typeof registerDemoCleanup>[0]) => registerDemoCleanup(queue, { config, service, pool, clock: defaultClock }), authConfig: authentication, emailFor, skipSetup: true as const,
    // Written in the recipient's language, as every sign-in link is.
    async sendMagicLink(input: { email: string; url: string; gymId: string }) {
      const recipient = await recipientFor(input.gymId, input.email);
      const rendered = await withLocale(recipient.locale, () => renderDemoLogin(input.url, t));
      await emailFor(input.gymId).sendEmail({ to: input.email, ...rendered });
    },
  };
}
