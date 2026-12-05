// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it, vi } from 'vitest';
import functionalFitness from '../../../../../packs/functional-fitness.json' with { type: 'json' };
import muayThai from '../../../../../packs/muay-thai.json' with { type: 'json' };

afterEach(() => {
  vi.doUnmock('../../../../../packs/functional-fitness.json');
  vi.doUnmock('../../../../../packs/muay-thai.json');
  vi.resetModules();
});

/** The pack file with every timer preset a second longer in its rounds. */
const changed = <Pack extends { timerPresets: readonly { roundSeconds: number }[] }>(pack: Pack) =>
  ({ default: { ...pack, timerPresets: pack.timerPresets.map((preset) => ({ ...preset, roundSeconds: preset.roundSeconds + 1 })) } });

it("gives a rankless flavour's preset timers a changed pack preset, under the flavour's names", async () => {
  vi.resetModules();
  vi.doMock('../../../../../packs/functional-fitness.json', () => changed(functionalFitness));
  vi.doMock('../../../../../packs/muay-thai.json', () => changed(muayThai));
  const fitness = (await import('./flavours/functional-fitness.js')).flavour;
  const thai = (await import('./flavours/muay-thai.js')).flavour;
  expect(fitness.timers.map(({ name, roundSeconds }) => [name, roundSeconds])).toEqual([['Tabata', 21], ['EMOM', 61], ['AMRAP 20', 1201]]);
  // The Tabata added for Muay Thai is no preset of its pack.
  expect(thai.timers.map(({ name, roundSeconds }) => [name, roundSeconds])).toEqual([['Muay Thai rounds', 181], ['Tabata', 20]]);
});
