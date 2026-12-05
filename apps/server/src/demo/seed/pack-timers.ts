// SPDX-License-Identifier: AGPL-3.0-only
import type { CreateRoundTimerRequest } from '@plaingym/shared/contracts';

/** What a flavour reads from a content pack file it imports. */
interface PackTimers {
  readonly id: string;
  readonly timerPresets: readonly (CreateRoundTimerRequest & { readonly id: string })[];
}

/** A content pack's timer presets, picked by name and in the order named, as the timers a flavour creates. */
export function presetTimers(pack: PackTimers, names: readonly string[]): readonly CreateRoundTimerRequest[] {
  return names.map((wanted) => {
    const preset = pack.timerPresets.find((item) => item.name === wanted);
    if (!preset) throw new Error(`The "${pack.id}" content pack has no timer preset "${wanted}"`);
    const { name, rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds } = preset;
    return { name, rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds };
  });
}
