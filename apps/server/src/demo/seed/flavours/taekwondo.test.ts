// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { matProfiles } from '../mat.js';
import { demoHouseholds, memberKey } from '../members.js';
import { flavour } from './taekwondo.js';
import { rankFlavourTests } from './rank-flavour.test-helper.js';

it('gives a poom only to a child under 15 in the kids program', () => {
  const holders = Object.entries(flavour.promotions).filter(([, list]) => list.some(([rank]) => rank.includes(' poom ')));
  const people = demoHouseholds.flatMap((home) => home.members);
  expect(holders.length).toBeGreaterThan(0);
  for (const [name] of holders) {
    expect(matProfiles[name]!.track, name).toBe('kids');
    expect(people.find((person) => memberKey(person) === name)!.age, name).toBeLessThan(15);
  }
});

describe('the taekwondo school flavour', () => rankFlavourTests(flavour, 'taekwondo', { name: 'Fundamentals', program: 'Taekwondo' },
  '2027-05-19T03:00:00Z'));
