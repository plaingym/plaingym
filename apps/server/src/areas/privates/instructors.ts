// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq } from 'drizzle-orm';
import { forGym, privateInstructors, staffProfiles, revisionGuard, assertRevised, RevisionConflictError, uuidv7, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { privatesAudit, t } from './catalog.js';

export const instructorCreated = 'privates.instructor.created';
export const instructorUpdated = 'privates.instructor.updated';

const columns = { id: privateInstructors.id, staffProfileId: privateInstructors.staffProfileId, displayName: staffProfiles.displayName,
  active: privateInstructors.active, revision: privateInstructors.revision };
const joined = (tx: Transaction) => tx.select(columns).from(privateInstructors)
  .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId)));

/**
 * Which staff profiles teach privates. Marking a profile the first time creates its instructor row; unmarking keeps the row,
 * its rates and its bookings, and the instructor has no open times until marked again.
 */
export function createPrivateInstructorService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return {
    async list(gymId: string, input: unknown) {
      const query = c.privateInstructorListQuerySchema.parse(input);
      return scope(gymId, async tx => {
        const total = await tx.$count(privateInstructors);
        const rows = await joined(tx).orderBy(asc(staffProfiles.displayName), asc(privateInstructors.id)).limit(query.limit).offset(query.offset);
        return { data: rows.map(row => c.privateInstructorSchema.parse(row)), pagination: { limit: query.limit, offset: query.offset, total } };
      });
    },
    /** `revision` is absent exactly when the profile has no instructor row yet; otherwise it must be the row's (409). */
    async set(context: MutationContext, staffProfileId: string, input: c.SetPrivateInstructorRequest) {
      const { active, revision } = c.setPrivateInstructorRequestSchema.parse(input);
      return scope(context.gymId, async tx => {
        const [profile] = await tx.select({ id: staffProfiles.id, displayName: staffProfiles.displayName }).from(staffProfiles)
          .where(eq(staffProfiles.id, staffProfileId));
        if (!profile) throw new AppError('not_found', t('privates/catalog:staffProfileNotFound'));
        const [before] = await tx.select().from(privateInstructors).where(eq(privateInstructors.staffProfileId, staffProfileId)).for('update');
        const present = (row: typeof privateInstructors.$inferSelect) => c.privateInstructorSchema.parse({ id: row.id,
          staffProfileId: row.staffProfileId, displayName: profile.displayName, active: row.active, revision: row.revision });
        if (!before) {
          if (revision !== undefined) throw new RevisionConflictError();
          const now = clock.now();
          // A concurrent first mark inserts nothing here and answers conflict, like a stale revision.
          const [row] = await tx.insert(privateInstructors).values({ id: uuidv7(now.getTime()), gymId: context.gymId, staffProfileId, active, createdAt: now })
            .onConflictDoNothing({ target: [privateInstructors.gymId, privateInstructors.staffProfileId] }).returning();
          if (!row) throw new RevisionConflictError();
          const result = present(row);
          await privatesAudit(tx, context, clock, instructorCreated, 'private_instructor', row.id, undefined, result);
          return result;
        }
        if (revision === undefined) throw new RevisionConflictError();
        const guard = revisionGuard(privateInstructors.revision, revision);
        const row = assertRevised(await tx.update(privateInstructors).set({ active, revision: guard.next })
          .where(and(eq(privateInstructors.id, before.id), guard.matches)).returning());
        const result = present(row);
        await privatesAudit(tx, context, clock, instructorUpdated, 'private_instructor', row.id, present(before), result);
        return result;
      });
    },
  };
}
export type PrivateInstructorService = ReturnType<typeof createPrivateInstructorService>;
