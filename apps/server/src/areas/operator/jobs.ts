// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';

/** The operator API runs no jobs of its own; an action that needs one calls a service that queues it. */
export const jobs: readonly JobRegistration[] = [];
