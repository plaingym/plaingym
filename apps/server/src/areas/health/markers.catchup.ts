// SPDX-License-Identifier: AGPL-3.0-only
import { lockGymForMarkers, setGymMarkerLatest, setGymMarkerOnce } from '@plaingym/db';
import type { AuditCatchupStep, CatchupAuditRow } from '../../core/audit-catchup.js';

type Marker = Parameters<typeof setGymMarkerOnce>[1];
/** Each marker is named after its audit action. `once` keeps the first time; the others move to the latest. */
const markers: Record<Marker['key'], { once: boolean; subject: 'gym' | 'image' }> = {
  'auth.leftover_staff_passwords_checked': { once: true, subject: 'gym' },
  'gym.deletion_started': { once: false, subject: 'gym' },
  'gym.suspended': { once: false, subject: 'gym' },
  'waiver.signature_image.claimed': { once: false, subject: 'image' },
  'waiver.signature_image.deleted': { once: true, subject: 'image' },
};

/** The marker an audit row stands for, if it names the gym itself or a signature image as its marker does. */
function markerOf(gymId: string, row: CatchupAuditRow): Marker | undefined {
  const key = row.action as Marker['key'];
  const named = markers[key].subject === 'gym' ? row.targetId === gymId : row.targetType === 'waiver_signature_image';
  return named ? { gymId, key, subjectId: row.targetId, at: row.occurredAt } : undefined;
}

/**
 * The gym's once-only markers (`gym_markers`) that a release recorded only as audit rows: a once-only one is set if it
 * isn't, and one that moves only ever moves forward, so what is already there stays.
 */
export const gymMarkersCatchup: AuditCatchupStep = {
  key: 'gym_markers',
  actions: Object.keys(markers),
  async apply(tx, gymId, rows) {
    const found = rows.flatMap(row => markerOf(gymId, row) ?? []).sort((a, b) => a.at.getTime() - b.at.getTime());
    // The gym before its markers, as an operator's suspend and a gym deletion's start take them.
    if (found.length) await lockGymForMarkers(tx, gymId);
    for (const marker of found) await (markers[marker.key].once ? setGymMarkerOnce : setGymMarkerLatest)(tx, marker);
  },
};
