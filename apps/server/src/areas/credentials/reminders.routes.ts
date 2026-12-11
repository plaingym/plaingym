// SPDX-License-Identifier: AGPL-3.0-only
// Settings → Credentials, a type's expiry reminders: the days before expiry and the reminder on the day.
import { and, eq } from 'drizzle-orm';
import { assertRevised, credentialTypes, forGym, revisionGuard, writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import type { RequestContext } from '../../core/context.js';
import { credentialRoute } from './route-helpers.js';
import { typeViews } from './types.js';
import { visibleType, type CredentialActor } from './view.js';

export function createCredentialReminderOptions(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  return {
    /**
     * Saves the type's reminder days (largest first) and the reminder on the day. A restricted type is in no email and a
     * type without an expiry has nothing to remind of, so both refuse reminders; turning them off is always allowed.
     */
    async update(actor: CredentialActor, id: string, input: c.UpdateCredentialRemindersRequest) {
      const body = c.updateCredentialRemindersRequestSchema.parse(input);
      const reminderDays = [...body.reminderDays].sort((a, b) => b - a), on = reminderDays.length > 0 || body.remindOnDay;
      return scope(actor.gymId, async tx => {
        const [found] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, id)).for('update');
        const before = visibleType(actor, found);
        if (on && before.restricted) throw new AppError('invalid_request', 'A restricted type sends no reminders', { reason: ['restricted'] });
        if (on && !before.expires) throw new AppError('invalid_request', 'Only an expiring type has reminders', { reason: ['not_expiring'] });
        const guard = revisionGuard(credentialTypes.revision, body.revision), now = clock.now();
        const row = assertRevised(await tx.update(credentialTypes).set({ reminderDays, remindOnDay: body.remindOnDay, revision: guard.next })
          .where(and(eq(credentialTypes.id, id), guard.matches)).returning());
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.type.reminders_updated',
          targetType: 'credential_type', targetId: id, before: { reminderDays: before.reminderDays, remindOnDay: before.remindOnDay, revision: before.revision },
          after: { reminderDays: row.reminderDays, remindOnDay: row.remindOnDay, revision: row.revision }, occurredAt: now, createdAt: now });
        return { data: (await typeViews(tx, [row]))[0]! };
      });
    },
  };
}
export type CredentialReminderOptions = ReturnType<typeof createCredentialReminderOptions>;

export function createCredentialReminderRoutes(supplied?: CredentialReminderOptions) {
  const current = (context: RequestContext) => supplied ?? createCredentialReminderOptions({ clock: context.clock });
  return [credentialRoute(c.credentialRemindersContracts.updateReminders, (actor, params, _query, body, context) =>
    current(context).update(actor, params.typeId!, body as c.UpdateCredentialRemindersRequest))];
}
export const routes = createCredentialReminderRoutes();
