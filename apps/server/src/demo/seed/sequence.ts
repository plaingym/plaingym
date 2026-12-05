// SPDX-License-Identifier: AGPL-3.0-only
import type { SeedStep } from './index.js';

/**
 * Steps run one after another under one id: a seed module's whole work, which the seed itself runs as separate shared and
 * flavour steps. It has no kind, so a run of one kind of step refuses it.
 */
export function seedSequence(id: string, ...steps: readonly SeedStep[]): SeedStep {
  return { id, async run(context) { for (const step of steps) await step.run(context); } };
}
