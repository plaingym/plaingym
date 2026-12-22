// SPDX-License-Identifier: AGPL-3.0-only
import { ne } from 'drizzle-orm';
import { forGym, forSystem, gyms, type Transaction } from '@plaingym/db';

export interface GymScopes { readonly forGym: typeof forGym; readonly forSystem: typeof forSystem }

/**
 * Runs `visit` in every gym of the install but `gymId` (`null`: in every gym), whatever the gym's status, until it answers `true`. Each gym gets
 * its own short transaction on the application pool, so row-level security limits every read to one gym, and no lock or
 * connection is held across gyms. The scan is no snapshot: a caller that acts on it must notice by itself what changed
 * meanwhile. Only for infrastructure that must not break another gym, such as removing a login: what it finds must never
 * reach a gym.
 */
export async function visitOtherGyms(gymId: string | null, visit: (tx: Transaction) => Promise<boolean>, scopes: GymScopes = { forGym, forSystem }): Promise<void> {
  const others = await scopes.forSystem(tx => tx.select({ id: gyms.id }).from(gyms).where(gymId === null ? undefined : ne(gyms.id, gymId)));
  for (const other of others) if (await scopes.forGym(other.id, visit)) return;
}
