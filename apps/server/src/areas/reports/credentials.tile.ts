// SPDX-License-Identifier: AGPL-3.0-only
// The gym's switch for the dashboard's credentials tile, one of its credential options (off until a gym turns it on).
import { and, eq } from 'drizzle-orm';
import { assertRevised, credentialSettings, forGym, revisionGuard, RevisionConflictError, uuidv7, writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import type { CredentialActor } from '../credentials/view.js';

type SettingsRow = typeof credentialSettings.$inferSelect;
const view = (row: SettingsRow) => c.credentialSettingsSchema.parse({ dashboardTile: row.dashboardTile, staffDigest: row.staffDigest,
  revision: row.revision });

export function createCredentialTileService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  return {
    /** Saves the switch against the options' revision (0 while the gym has saved none), audited in the same transaction. */
    async set(actor: Pick<CredentialActor, 'gymId' | 'userId'>, input: c.CredentialTileRequest) {
      const body = c.credentialTileRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const now = clock.now();
        const [before] = await tx.select().from(credentialSettings).where(eq(credentialSettings.gymId, actor.gymId)).for('update');
        let row: SettingsRow;
        if (!before) {
          if (body.revision !== 0) throw new RevisionConflictError();
          // Another save that created the row first wins; this one is stale.
          const [created] = await tx.insert(credentialSettings).values({ id: uuidv7(now.getTime()), gymId: actor.gymId, createdAt: now,
            dashboardTile: body.enabled }).onConflictDoNothing().returning();
          if (!created) throw new RevisionConflictError();
          row = created;
        } else {
          const guard = revisionGuard(credentialSettings.revision, body.revision);
          row = assertRevised(await tx.update(credentialSettings).set({ dashboardTile: body.enabled, revision: guard.next })
            .where(and(eq(credentialSettings.id, before.id), guard.matches)).returning());
        }
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.settings.updated',
          targetType: 'credential_settings', targetId: row.id, before: before ? { dashboardTile: before.dashboardTile } : null,
          after: { dashboardTile: row.dashboardTile }, occurredAt: now, createdAt: now });
        return { data: view(row) };
      });
    },
  };
}
