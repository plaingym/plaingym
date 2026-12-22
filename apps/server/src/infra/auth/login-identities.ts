// SPDX-License-Identifier: AGPL-3.0-only
import { inArray } from 'drizzle-orm';
import { authUser } from '@plaingym/db';
import { systemDatabase } from '@plaingym/db/client';
import { assertNoTransaction } from '@plaingym/shared/transaction';

/** The name a login was created with and the address it signs in with. */
export interface LoginIdentity { readonly name: string; readonly email: string }
export type LoginIdentityReader = (userIds: readonly string[]) => Promise<ReadonlyMap<string, LoginIdentity>>;

/**
 * Reads the identities behind logins the caller found linked in its own gym. Logins are install-wide, so only a comparison
 * may use them: never show a gym the name. Runs outside the caller's transaction, on this module's pool.
 */
export function createLoginIdentityReader(database = systemDatabase): LoginIdentityReader {
  return async userIds => {
    assertNoTransaction('auth.loginIdentities');
    if (!userIds.length) return new Map();
    const rows = await database().select({ id: authUser.id, name: authUser.name, email: authUser.email }).from(authUser)
      .where(inArray(authUser.id, [...new Set(userIds)]));
    return new Map(rows.map(({ id, ...identity }) => [id, identity]));
  };
}
