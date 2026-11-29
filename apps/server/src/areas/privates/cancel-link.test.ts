// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { createPrivateCancelLinks } from './cancel-link.js';

const key = (fill: number, length = 32) => new Uint8Array(length).fill(fill);

describe('private lesson cancel links', () => {
  it('names the one booking it was signed for, in its own gym, with its own key', () => {
    const links = createPrivateCancelLinks(key(7)), gymId = uuidv7(), bookingId = uuidv7();
    const token = links.sign(gymId, bookingId);
    expect(token).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(links.verify(gymId, token)).toBe(bookingId);
    expect(links.verify(gymId.toUpperCase(), links.sign(gymId, bookingId.toUpperCase()))).toBe(bookingId);
    expect(links.verify(uuidv7(), token)).toBeNull();
    expect(createPrivateCancelLinks(key(8)).verify(gymId, token)).toBeNull();
    for (let index = 0; index < token.length; index++) {
      const changed = token.slice(0, index) + (token[index] === 'A' ? 'B' : 'A') + token.slice(index + 1);
      expect(links.verify(gymId, changed), `character ${index}`).toBeNull();
    }
    for (const bad of ['', token.slice(1), token + 'A', token.replace(/.$/, '='), `${token.slice(0, 63)}.`]) expect(links.verify(gymId, bad)).toBeNull();
  });
  it('refuses a key under 32 bytes and an ID that is not a UUID', () => {
    expect(() => createPrivateCancelLinks(key(1, 31))).toThrow('at least 32 bytes');
    expect(() => createPrivateCancelLinks(key(1)).sign(uuidv7(), 'booking')).toThrow('UUID');
  });
});
