// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { expectValidFlavour } from './flavour.test-helper.js';
import { flavour } from './muay-thai.js';
import { expectRanklessSandbox, presetShapes } from './rankless-seed.test-helper.js';

const db = useTestDatabase();

it('resolves every class against its content pack, which has no ranks', async () => {
  await expectValidFlavour(flavour, 'muay-thai');
  expect(flavour.ranks).toBe(false);
});

it("offers the pack's round preset first", async () => {
  expect(flavour.timers.slice(0, 1).map(({ name: _name, ...shape }) => shape)).toEqual(await presetShapes(flavour));
});

it('seeds a sandbox with no rank rows, its children in the kids classes', { timeout: 120_000 }, async () => {
  await expectRanklessSandbox(db, flavour, { name: 'Fundamentals', program: 'Muay Thai Fundamentals' });
});
