// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { expectValidFlavour } from './flavour.test-helper.js';
import { flavour } from './functional-fitness.js';
import { demoChildren, expectRanklessSandbox, presetShapes } from './rankless-seed.test-helper.js';

const db = useTestDatabase();

it('resolves every class against its content pack, which has no ranks', async () => {
  await expectValidFlavour(flavour, 'functional-fitness');
  expect(flavour.ranks).toBe(false);
});

it("lists the pack's timer presets: Tabata, EMOM and AMRAP", async () => {
  expect(flavour.timers.map((timer) => timer.name)).toEqual(['Tabata', 'EMOM', 'AMRAP 20']);
  expect(flavour.timers.map(({ name: _name, ...shape }) => shape)).toEqual(await presetShapes(flavour));
});

it('has a teen class in place of kids classes, and gym rules as its text document', () => {
  expect(new Set(flavour.templates.filter((item) => item.track === 'kids').map((item) => item.name))).toEqual(new Set(['Teen Strength']));
  expect(flavour.templates.filter((item) => /kids/i.test(item.name))).toEqual([]);
  expect(flavour.creed.title).toBe('Gym rules');
});

it("seeds a sandbox with no rank rows, the households' children members of the teen class", { timeout: 120_000 }, async () => {
  // Every child of the sample households attends Teen Strength and no other class (checked by the helper).
  expect(demoChildren.length).toBeGreaterThan(0);
  await expectRanklessSandbox(db, flavour, { name: 'Foundations', program: 'Fitness Foundations' });
});
