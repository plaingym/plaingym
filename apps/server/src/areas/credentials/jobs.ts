// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';
import { jobs as proofJobs } from './proofs.jobs.js';
import { jobs as noticeJobs } from './reminders.jobs.js';
import { jobs as reviewJobs } from './review.jobs.js';

export const jobs: readonly JobRegistration[] = [...proofJobs, ...noticeJobs, ...reviewJobs];
