// SPDX-License-Identifier: AGPL-3.0-only
import { describe } from 'vitest';
import { flavour } from './karate.js';
import { rankFlavourTests } from './rank-flavour.test-helper.js';

describe('the karate dojo flavour', () => rankFlavourTests(flavour, 'karate', { name: 'Fundamentals', program: 'Karate Fundamentals' },
  '2027-04-07T03:00:00Z'));
