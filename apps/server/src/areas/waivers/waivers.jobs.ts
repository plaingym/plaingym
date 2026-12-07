// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';
import type { WaiverOptions } from './waivers.js';
import { sweepSignatureImages } from './signature-images.js';
import { sweepTemplateDocuments, TEMPLATE_DOCUMENT_SWEEP_JOB } from './template-documents.sweep.js';

export const SIGNATURE_IMAGE_SWEEP_JOB = 'waivers.signature-images.sweep';
export { TEMPLATE_DOCUMENT_SWEEP_JOB };
const cron = '20 3 * * *';
// Daily, as each run lists the gym's uploads: an unnamed template upload goes within two days of being stored.
const templateCron = '53 3 * * *';
type SweepOptions = Pick<WaiverOptions, 'uploadsFor' | 'scope'>;
async function sweep(options: SweepOptions, gymId: string, now: Date) {
  await sweepSignatureImages({ gymId, uploads: await options.uploadsFor(gymId), now, ...(options.scope ? { scope: options.scope } : {}) });
}
async function sweepTemplates(options: SweepOptions, gymId: string, now: Date) {
  await sweepTemplateDocuments({ gymId, uploads: await options.uploadsFor(gymId), now, ...(options.scope ? { scope: options.scope } : {}) });
}
// A gym's whole waiver folder is listed and checked, so the sweep runs in the batch lane.
export function createWaiverImageSweepJobs(options: SweepOptions): JobRegistration[] {
  return [{ id: SIGNATURE_IMAGE_SWEEP_JOB, cron, lane: 'batch', async handler(_payload, context) {
    await sweep(options, context.gymId, context.clock.now());
  } }];
}
export function createTemplateDocumentSweepJobs(options: SweepOptions): JobRegistration[] {
  return [{ id: TEMPLATE_DOCUMENT_SWEEP_JOB, cron: templateCron, async handler(_payload, context) {
    await sweepTemplates(options, context.gymId, context.clock.now());
  } }];
}
let configured: SweepOptions | undefined;
export function configureWaiverImageSweep(options: SweepOptions) { configured = options; }
const configuredOptions = () => { if (!configured) throw new Error('Waiver sweeps are not configured'); return configured; };
export const jobs: readonly JobRegistration[] = [{ id: SIGNATURE_IMAGE_SWEEP_JOB, cron, lane: 'batch', async handler(_payload, context) {
  if (!configured) throw new Error('Waiver image sweep is not configured');
  await sweep(configured, context.gymId, context.clock.now());
} }, { id: TEMPLATE_DOCUMENT_SWEEP_JOB, cron: templateCron, async handler(_payload, context) {
  await sweepTemplates(configuredOptions(), context.gymId, context.clock.now());
} }];
