// SPDX-License-Identifier: AGPL-3.0-only
import type { forGym } from '@plaingym/db';
import type { JobRegistration } from '../../core/registry.js';
import { configuredProofUploads, createCredentialProofsService, installProofRetention, type ProofUploads } from './proofs.js';

export const proofSweepJob = 'credentials.proofs.sweep';

/**
 * Hourly per gym: deletes the files retention no longer keeps, and retries a delete that failed after its record changed
 * (`proofs.ts`, `sweep`). A storage failure throws, and the queue retries it. Without file storage there are no files.
 */
export function createCredentialProofJobs(uploadsFor?: ProofUploads, scope?: typeof forGym): readonly JobRegistration[] {
  return [{ id: proofSweepJob, cron: '41 * * * *', async handler(_payload, context) {
    const storage = uploadsFor ?? configuredProofUploads();
    if (!storage) return;
    await createCredentialProofsService({ uploadsFor: storage, clock: context.clock, retention: installProofRetention(), ...(scope ? { scope } : {}) })
      .sweep(context.gymId);
  } }];
}
export const jobs = createCredentialProofJobs();
