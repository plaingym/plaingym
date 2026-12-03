// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';
import { displayDocumentOptions } from './documents.js';
import { createDocumentFileSweep, createDocumentFileSweepJobs } from './documents.sweep.js';

// The sweep uses the file storage and clock the runtime gave the documents service.
export const jobs: readonly JobRegistration[] = createDocumentFileSweepJobs(() => createDocumentFileSweep(displayDocumentOptions()));
