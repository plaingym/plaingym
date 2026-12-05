// SPDX-License-Identifier: AGPL-3.0-only
import type { CreateRoundTimerRequest } from '@plaingym/shared/contracts';

/** What a flavour reads from a content pack file it imports. */
interface PackTimers {
  readonly id: string;
  readonly timerPresets: readonly (CreateRoundTimerRequest & { readonly id: string })[];
}

/**
 * A content pack's timer presets, picked by name and in the order named, as the timers a flavour creates. A flavour
 * that calls a preset by its own name gives it as `{ preset, name }`; the settings stay the pack's.
 */
export function presetTimers(pack: PackTimers, picks: readonly (string | { readonly preset: string; readonly name: string })[]):
  readonly CreateRoundTimerRequest[] {
  return picks.map((pick) => {
    const wanted = typeof pick === 'string' ? pick : pick.preset;
    const preset = pack.timerPresets.find((item) => item.name === wanted);
    if (!preset) throw new Error(`The "${pack.id}" content pack has no timer preset "${wanted}"`);
    const { rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds } = preset;
    return { name: typeof pick === 'string' ? preset.name : pick.name, rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds };
  });
}
