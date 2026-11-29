// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { hasControlCharacter } from './control-characters.js';

const char = (code: number) => String.fromCodePoint(code);

describe('hasControlCharacter', () => {
  it.each([0x00, 0x09, 0x0a, 0x0d, 0x1f, 0x7f, 0x85, 0x9f, 0x2028, 0x2029])('matches code point %i', code => {
    expect(hasControlCharacter(`Parent${char(code)}Notice`)).toBe(true);
  });
  it.each([0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069])('matches the bidirectional control at code point %i', code => {
    expect(hasControlCharacter(`Alex${char(code)}Rivera`)).toBe(true);
  });
  it('accepts names, phone numbers and right-to-left text without control characters', () => {
    for (const value of ['Alex Rivera', "O'Brien-Smith", '+1 (604) 555-0100', 'José Ñúñez', '李小龍',
      'محمد علي', 'דוד כהן', 'Sam محمد', 'Dana דוד', '']) expect(hasControlCharacter(value)).toBe(false);
  });
  it('accepts the directional marks plain text uses', () => {
    // Left-to-right and right-to-left marks (U+200E, U+200F) and the Arabic letter mark (U+061C) don't reorder text.
    for (const code of [0x200e, 0x200f, 0x061c]) expect(hasControlCharacter(`Dana${char(code)}`)).toBe(false);
  });
});
