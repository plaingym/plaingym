// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Local test mode (`LOCAL_TEST_MODE=true`, read once at start): an install tried on the owner's own network before it
 * has a public address. It is for testing only, and the server holds that: it refuses live Stripe keys and keeps the
 * billing, member email and member text switches off, while every admin, portal and kiosk screen, the sign-in page and
 * the setup wizard say so. Any other value, or none, is off.
 */
export function localTestMode(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.LOCAL_TEST_MODE === 'true';
}
