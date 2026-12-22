// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import type { GymContext } from '../../core/context.js';
import { clock as defaultClock } from '../../core/clock.js';
import { logError, logInfo } from '../../core/log.js';
import { foundationSeed } from './foundation.js';
import { matSeed } from './mat.js';
import { attendanceYearSeed } from './attendance-year.js';
import { promotionCertificatesSeed } from './promotion-certificates.js';
import { householdsSeed, membersSeed, staffSeed } from './members.js';
import { billingSeed } from './billing.js';
import type { BillingSeedProvider } from './billing-payments.js';
import { studentSeed, studentTrainingSeed } from './portal.js';
import { waiversSeed } from './waivers.js';
import { websiteSeed } from './website.js';
import { websiteDesignSeed } from './website-design.js';
import { brandSeed } from './brand.js';
import { catalogExtrasSeed } from './catalog-extras.js';
import { smsSeed } from './sms.js';
import { privatesSeed } from './privates.js';
import { coverSeed } from './cover.js';
import { privateBookingsSeed } from './private-bookings.js';
import { credentialsSeed } from './credentials.js';
import { memberNotesSeed } from './member-notes.js';
import { displayContentSeed, displaySettingsSeed } from './displays.js';
import { flavourOf, type DemoFlavour } from './flavours/index.js';
import type { WaiverOptions } from '../../areas/waivers/waivers.js';
import { proofRetentionFromEnv, type ProofInstallRetention } from '../../areas/credentials/proofs.js';
import { createRuntimeUploads } from '../../infra/storage/runtime.js';
import { parseEncryptionKey } from '../../core/secrets.js';
import { demoBootCheck } from '../config.js';
import { createDemoPayments } from '../payments.js';

/** The gym being seeded, and the flavour its flavour steps write (`flavourOf`); without one, the default flavour. */
export interface SeedContext extends GymContext { readonly flavour?: DemoFlavour }
/**
 * `shared` steps write what every flavour has and never read the flavour; `flavour` steps write the flavour's content,
 * or need what another flavour step wrote. Every shared step can run before every flavour step, so a gym seeded with
 * only the shared steps can get its flavour steps later.
 */
export type SeedKind = 'shared' | 'flavour';
export interface SeedStep { readonly id: string; readonly kind?: SeedKind; run(context: SeedContext): Promise<void>; }
type SeedOptions = WaiverOptions & Pick<NonNullable<Parameters<typeof membersSeed>[0]>, 'pinSecret'> & {
  billingPaymentsFor?: (gymId: string) => Promise<BillingSeedProvider>;
  log?: (line: string) => void;
  /** The install's `CREDENTIAL_PROOF_RETENTION`, which the seed command reads from its environment as the runtime does. */
  proofRetention?: ProofInstallRetention;
};
/** Every step, the shared ones first. */
export function createSeeds(options: SeedOptions): readonly SeedStep[] {
  const billing: SeedStep = options.billingPaymentsFor ? billingSeed({ scope: options.scope ?? forGym,
    clock: options.clock ?? defaultClock, paymentsFor: options.billingPaymentsFor }) : {
    id: 'billing', kind: 'shared', async run() {
      (options.log ?? (line => process.stderr.write(line + '\n')))('Demo billing seed skipped: DEMO_STRIPE_TEST_KEY is not configured; sandbox billing is not configured.');
    },
  };
  return [householdsSeed(options), billing, waiversSeed(options), studentSeed(options), smsSeed(options), displaySettingsSeed(options), memberNotesSeed(options),
    websiteDesignSeed(options), catalogExtrasSeed(options),
    foundationSeed(options), staffSeed(options), matSeed(options), promotionCertificatesSeed(options), studentTrainingSeed(options), attendanceYearSeed(options), websiteSeed(options),
    brandSeed(options), privatesSeed(options), coverSeed(options), privateBookingsSeed(options), credentialsSeed(options), displayContentSeed(options)];
}
type RunOptions = Partial<SeedOptions> & {
  env?: NodeJS.ProcessEnv;
  /** Runs only the steps of this kind: the shared ones, or the flavour ones on a gym the shared ones already filled. */
  part?: SeedKind | undefined;
};
/** Each step owns its transactions and must tolerate retrying the seed. */
export async function runSeeds(context: SeedContext, steps?: readonly SeedStep[], options: RunOptions = {}): Promise<void> {
  if (!steps) {
    const env = options.env ?? process.env;
    const config = demoBootCheck(env);
    const payments = createDemoPayments({ config, ...options });
    // This resolver exists only for a seed invocation, is closed afterwards and
    // never escapes into an HTTP feature. Both sandbox creation and the CLI use it.
    const uploads = options.uploadsFor ? undefined : createRuntimeUploads(env, parseEncryptionKey(env.APP_ENCRYPTION_KEY ?? ''), async () => 'http://localhost');
    const { billingPaymentsFor, ...seedOptions } = options;
    try { await runSeeds(context, createSeeds({ ...seedOptions, uploadsFor: options.uploadsFor ?? uploads!.forSeed,
      proofRetention: options.proofRetention ?? proofRetentionFromEnv(env),
      ...(config.stripe ? { billingPaymentsFor: billingPaymentsFor ?? payments.forSeed } : {}) }), options); }
    finally { uploads?.close(); }
    return;
  }
  if (new Set(steps.map((step) => step.id)).size !== steps.length) throw new Error('Duplicate seed step');
  const unmarked = options.part && steps.find((step) => !step.kind);
  if (unmarked) throw new Error(`Seed step ${unmarked.id} is neither shared nor flavour`);
  const selected = options.part ? steps.filter((step) => step.kind === options.part) : steps;
  const seeded: SeedContext = { ...context, flavour: flavourOf(context) };
  const started = performance.now();
  const report = (event: string, fields: Record<string, string | number>) => options.log
    ? options.log(JSON.stringify({ level: 'info', event, gymId: context.gymId, ...fields }))
    : logInfo(event, { gymId: context.gymId, ...fields });
  for (const step of selected) {
    const stepStarted = performance.now();
    report('demo.seed_started', { step: step.id });
    try { await step.run(seeded); report('demo.seed_completed', { step: step.id, elapsedMs: Math.round(performance.now() - stepStarted) }); }
    catch (error) {
      logError('demo.seed_failed', { gymId: context.gymId, step: step.id, elapsedMs: Math.round(performance.now() - stepStarted) }, error);
      throw error;
    }
  }
  report('demo.seed_completed_all', { elapsedMs: Math.round(performance.now() - started) });
}
