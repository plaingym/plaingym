// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';
import { jobs as bookingJobs } from './booking.jobs.js';
import { jobs as cancelJobs } from './cancel.jobs.js';
import { jobs as erasureJobs } from './erasure.js';
import { jobs as packsJobs } from './packs.jobs.js';

export const jobs: readonly JobRegistration[] = [...bookingJobs, ...cancelJobs, ...erasureJobs, ...packsJobs];
