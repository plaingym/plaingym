// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, lt } from 'drizzle-orm';
import type { Transaction } from './client.js';
import { gyms } from './schema/gyms.js';
import { gymMarkers } from './schema/markers.js';

/** A marker's key, named after the audit action written beside it; `gym_markers_key_check` holds the same list. */
export type GymMarkerKey = 'auth.leftover_staff_passwords_checked' | 'gym.deletion_started' | 'gym.suspended'
  | 'waiver.signature_image.claimed' | 'waiver.signature_image.deleted';
/** A marker of the gym in the transaction's scope: the gym itself, or one subject of it (a signature image's ID). */
export interface GymMarker { readonly gymId: string; readonly key: GymMarkerKey; readonly subjectId: string; readonly at: Date }

/** When the marker was set (its latest time, for one that moves), or undefined while it isn't. Reads only the scope's gym. */
export async function readGymMarker(tx: Transaction, key: GymMarkerKey, subjectId: string): Promise<Date | undefined> {
  const [row] = await tx.select({ setAt: gymMarkers.setAt }).from(gymMarkers)
    .where(and(eq(gymMarkers.key, key), eq(gymMarkers.subjectId, subjectId))).limit(1);
  return row?.setAt;
}
/**
 * Locks the gym row `for key share`, as a new marker's foreign key does. A suspend and a deletion's start lock that row
 * before their marker, so a transaction that sets their markers without changing the gym calls this first: taking the two
 * in the other order can deadlock with them.
 */
export async function lockGymForMarkers(tx: Transaction, gymId: string): Promise<void> {
  await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('key share');
}
/**
 * Sets the marker unless it is set, keeping the first time. Returns whether this call set it: of two transactions setting
 * it at once, the second waits on the unique key and gets false once the first commits.
 */
export async function setGymMarkerOnce(tx: Transaction, marker: GymMarker): Promise<boolean> {
  const rows = await tx.insert(gymMarkers).values({ gymId: marker.gymId, key: marker.key, subjectId: marker.subjectId, setAt: marker.at })
    .onConflictDoNothing().returning({ id: gymMarkers.id });
  return rows.length > 0;
}
/** Sets the marker, or moves a set one to `at` when that is later, so it always holds the latest time. */
export async function setGymMarkerLatest(tx: Transaction, marker: GymMarker): Promise<void> {
  await tx.insert(gymMarkers).values({ gymId: marker.gymId, key: marker.key, subjectId: marker.subjectId, setAt: marker.at })
    .onConflictDoUpdate({ target: [gymMarkers.gymId, gymMarkers.key, gymMarkers.subjectId], set: { setAt: marker.at },
      setWhere: lt(gymMarkers.setAt, marker.at) });
}
