// SPDX-License-Identifier: AGPL-3.0-only
// Settings → Credentials, the weekly staff digest switch, kept in the gym's one credential settings row.
import { and, eq } from 'drizzle-orm';
import { assertRevised, credentialSettings, forGym, RevisionConflictError, revisionGuard, uuidv7, writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import type { RequestContext } from '../../core/context.js';
import { credentialRoute } from './route-helpers.js';
import type { CredentialActor } from './view.js';

export function createCredentialDigestOptions(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  return {
    /**
     * Turns the digest on or off. Revision 0 creates the gym's settings row (its other options stay off); a save that
     * finds the row moved on, or created meanwhile, is a conflict.
     */
    async update(actor: CredentialActor, input: c.UpdateCredentialDigestRequest) {
      const body = c.updateCredentialDigestRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const now = clock.now();
        const [before] = await tx.select().from(credentialSettings).where(eq(credentialSettings.gymId, actor.gymId)).for('update');
        let row;
        if (body.revision === 0) {
          if (before) throw new RevisionConflictError();
          [row] = await tx.insert(credentialSettings).values({ id: uuidv7(now.getTime()), gymId: actor.gymId, createdAt: now,
            staffDigest: body.staffDigest }).onConflictDoNothing().returning();
          if (!row) throw new RevisionConflictError();
        } else {
          const guard = revisionGuard(credentialSettings.revision, body.revision);
          row = assertRevised(await tx.update(credentialSettings).set({ staffDigest: body.staffDigest, revision: guard.next })
            .where(and(eq(credentialSettings.gymId, actor.gymId), guard.matches)).returning());
        }
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.settings.updated',
          targetType: 'credential_settings', targetId: row.id,
          before: before ? { staffDigest: before.staffDigest, revision: before.revision } : null,
          after: { staffDigest: row.staffDigest, revision: row.revision }, occurredAt: now, createdAt: now });
        return { data: c.credentialSettingsSchema.parse({ dashboardTile: row.dashboardTile, staffDigest: row.staffDigest, revision: row.revision }) };
      });
    },
  };
}
export type CredentialDigestOptions = ReturnType<typeof createCredentialDigestOptions>;

export function createCredentialDigestRoutes(supplied?: CredentialDigestOptions) {
  const current = (context: RequestContext) => supplied ?? createCredentialDigestOptions({ clock: context.clock });
  return [credentialRoute(c.credentialRemindersContracts.updateDigest, (actor, _params, _query, body, context) =>
    current(context).update(actor, body as c.UpdateCredentialDigestRequest))];
}
export const routes = createCredentialDigestRoutes();
