// SPDX-License-Identifier: AGPL-3.0-only
import { describe } from 'vitest';
import { flavour } from './judo.js';
import { rankFlavourTests } from './rank-flavour.test-helper.js';

describe('the judo club flavour', () => rankFlavourTests(flavour, 'judo', { name: 'Fundamentals', program: 'Judo Fundamentals' },
  '2027-07-21T09:00:00Z'));
