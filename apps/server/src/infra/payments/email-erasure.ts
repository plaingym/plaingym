// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { normalizePhone } from '@plaingym/shared/phone';

function erasureKey(secret: string): Buffer {
  if (!secret) throw new Error('Billing email erasure secret is required');
  return Buffer.from(hkdfSync('sha256', secret, new Uint8Array(0), 'plaingym billing email erasure v1', 32));
}

/** Identifies the address to clear without retaining its plaintext in a retry job. */
export function billingEmailDigest(email: string, secret: string): string {
  return 'k1:' + createHmac('sha256', erasureKey(secret)).update(email.trim().toLowerCase()).digest('hex');
}

/**
 * Names the key a digest was made with, so a retry under a changed install secret can tell its digest no longer matches.
 * Derived from the same key as the digest; it reveals neither the secret nor an address.
 */
export function billingEmailKeyId(secret: string): string {
  return createHmac('sha256', erasureKey(secret)).update('plaingym billing email erasure key id').digest('hex').slice(0, 16);
}

/** A contact name as two are compared: ignoring case, extra spaces and how accents are composed. */
export const comparableName = (name: string): string => name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

/** The forms a phone number is compared by: its international one (read in `country`) when it has one, and its digits. */
export function comparablePhones(phone: string | null | undefined, country?: string | null): string[] {
  const digits = phone?.replace(/\D/g, '') ?? '', international = normalizePhone(phone, country);
  return [...(international ? [international] : []), ...(digits ? [digits] : [])];
}

/** As `billingEmailDigest`, for a household's cleared contact name or one form of its phone; a kind never matches the other's. */
function contactDigest(kind: 'name' | 'phone', value: string, secret: string): string {
  return 'k1:' + createHmac('sha256', erasureKey(secret)).update(`plaingym erased contact ${kind}\n${value}`).digest('hex');
}
export const contactNameDigest = (name: string, secret: string): string => contactDigest('name', comparableName(name), secret);
/** One digest for each form of the number (`comparablePhones`), so the provider's copy matches however it is written. */
export const contactPhoneDigests = (phone: string | null | undefined, country: string | null | undefined, secret: string): string[] =>
  comparablePhones(phone, country).map(form => contactDigest('phone', form, secret));

/** What to clear, each named by the digest of the erased value: a field that holds something else is left alone. */
export interface ClearCustomerEmail {
  readonly householdId: string;
  /** The erased address, on the customer and the specified cards; without one no card is read. */
  readonly emailDigest?: string | undefined;
  /** The household contact name the erasure cleared, on the customer only. */
  readonly nameDigest?: string | undefined;
  /** The household contact phone the erasure cleared, on the customer only: any of its forms matches. */
  readonly phoneDigests?: readonly string[] | undefined;
  /** The gym's country at the erasure, to read a national number at the provider. */
  readonly country?: string | undefined;
  /** Install secret, supplied only while executing; never stored in a job or audit. */
  readonly secret: string;
  /** Every unrevoked card at erasure; never select replacement cards on retry. */
  readonly paymentMethodIds?: readonly string[] | undefined;
  /** Compatibility with jobs queued before every card was included. */
  readonly paymentMethodId?: string | undefined;
  /**
   * Clears the customer only, writing none of the methods above: a member who stays has the address. A bank account
   * already holding the placeholder is still listed.
   */
  readonly keepSavedMethods?: boolean | undefined;
}

/** Whether the provider's customer name is the cleared contact name. */
export const matchesContactName = (value: unknown, options: ClearCustomerEmail): boolean =>
  options.nameDigest !== undefined && typeof value === 'string' && !!value.trim() && contactNameDigest(value, options.secret) === options.nameDigest;
/** Whether the provider's customer phone is the cleared contact phone, in any of its forms. */
export const matchesContactPhone = (value: unknown, options: ClearCustomerEmail): boolean =>
  !!options.phoneDigests?.length && typeof value === 'string'
    && contactPhoneDigests(value, options.country, options.secret).some(digest => options.phoneDigests!.includes(digest));

export function matchesBillingEmail(value: unknown, digest: string | undefined, secret: string): boolean {
  if (digest === undefined || typeof value !== 'string' || !value.trim()) return false;
  // Drain already queued jobs; new erasures always emit a versioned, keyed digest.
  return (/^[a-f0-9]{64}$/.test(digest)
    ? createHash('sha256').update(value.trim().toLowerCase()).digest('hex')
    : billingEmailDigest(value, secret)) === digest;
}
