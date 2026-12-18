// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { takenByDisputes } from './dispute-records.js';

it.each<[string, number, (number | null)[], number[]]>([
  ['nothing beside the payment', 0, [3000], [3000]],
  ['less than the excess', 5000, [4999], [0]],
  ['the excess', 5000, [5000], [0]],
  ['more than the excess', 5000, [12000], [7000]],
  ['just under 99% of all of it', 5000, [14849], [9849]],
  ['99% of all of it', 5000, [14850], [10000]],
  ['more than Stripe took, by an exchange rate', 5000, [15100], [10000]],
  ['an unknown amount', 5000, [null], [10000]],
  ['two that share the excess', 5000, [3000, 4000], [0, 2000]],
  ['two after the first used it', 5000, [6000, 4000], [1000, 4000]],
])('counts what lost disputes took of a payment of 10000: %s', (_case, excessCents, disputed, taken) => {
  expect(takenByDisputes({ chargedCents: 10000, excessCents }, disputed)).toEqual(taken);
});
