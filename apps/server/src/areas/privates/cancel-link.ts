// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from 'node:crypto';

const idBytes = 16, macBytes = 32, tokenPattern = /^[A-Za-z0-9_-]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface PrivateCancelLinks {
  /** A token naming one booking of one gym: the booking's ID and an HMAC-SHA-256 over the gym and booking IDs, base64url. */
  sign(gymId: string, bookingId: string): string;
  /** The booking a token names, or null when it wasn't signed with this key for this gym. */
  verify(gymId: string, token: string): string | null;
}

/**
 * Signs and checks the links that let a booker cancel one private lesson without signing in. A token never expires:
 * the booking's cancellation cutoff, checked when it is used, limits when it works. The runtime derives the key.
 */
export function createPrivateCancelLinks(key: Uint8Array): PrivateCancelLinks {
  if (key.byteLength < 32) throw new Error('A private lesson cancel link key needs at least 32 bytes');
  const secret = Buffer.from(key);
  const mac = (gymId: string, bookingId: string) =>
    createHmac('sha256', secret).update(JSON.stringify(['private-lesson-cancel-v1', gymId.toLowerCase(), bookingId])).digest();
  return {
    sign(gymId, bookingId) {
      const id = bookingId.toLowerCase();
      if (!uuidPattern.test(id)) throw new Error('A booking ID is a UUID');
      return Buffer.concat([Buffer.from(id.replaceAll('-', ''), 'hex'), mac(gymId, id)]).toString('base64url');
    },
    verify(gymId, token) {
      if (!tokenPattern.test(token)) return null;
      const bytes = Buffer.from(token, 'base64url');
      // The pattern allows a last character whose spare bits aren't zero; only the one canonical spelling is accepted.
      if (bytes.length !== idBytes + macBytes || bytes.toString('base64url') !== token) return null;
      const hex = bytes.subarray(0, idBytes).toString('hex');
      const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      return timingSafeEqual(bytes.subarray(idBytes), mac(gymId, id)) ? id : null;
    },
  };
}
