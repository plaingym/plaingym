// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { flavour } from './bjj.js';
import { expectValidFlavour } from './flavour.test-helper.js';
import { defaultFlavourId, findFlavour, flavourOf, UnknownFlavourError } from './index.js';

it('resolves every class, rank and promotion against its content pack', async () => {
  await expectValidFlavour(flavour, 'bjj');
  expect(flavour.ranks).toBe(true);
});

it('is the default flavour, and an unknown id is refused with the list', () => {
  expect(defaultFlavourId).toBe('bjj');
  expect(findFlavour()).toBe(flavour);
  expect(flavourOf({})).toBe(flavour);
  expect(() => findFlavour('curling')).toThrow(UnknownFlavourError);
  expect(() => findFlavour('curling')).toThrow(/^Unknown demo flavour "curling"\. Known flavours: (?:[a-z-]+, )*bjj(?:, [a-z-]+)*$/);
});
