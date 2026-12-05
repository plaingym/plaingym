// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { coachingReportQuerySchema, type CoachingReportQuery, type CoachingReportResponse } from '@plaingym/shared/contracts';
import { coachingAggregate, type CoachingViewer } from './coaching.query.js';
import { reportBuckets, type ReportContext } from './range.js';
import { createContextTranslator } from '../../core/language.js';

const t = createContextTranslator();

type Data = CoachingReportResponse['data'];

/** Owners and admins read every coach; anyone else only the staff profile linked to their own login. */
function viewerOf(context: ReportContext): CoachingViewer {
  const roles = context.staff?.roles ?? [];
  if (roles.includes('owner') || roles.includes('admin')) return { scope: 'all' };
  return { scope: 'own', userId: context.staff?.userId ?? null };
}

/**
 * Classes each coach taught per gym-local month: scheduled sessions (open training included) that started before the
 * request's clock, counted for the session's current coach; a session without a coach counts for no one. A cover is one of those whose cover request that coach took.
 */
export function createCoachingReportService({ scope = forGym }: { scope?: typeof forGym } = {}) {
  return {
    async get(context: ReportContext, input: CoachingReportQuery): Promise<CoachingReportResponse> {
      const parsed = coachingReportQuerySchema.safeParse(input);
      if (!parsed.success) throw new AppError('invalid_request', t('reports/errors:coaching'));
      const query = parsed.data, boundaries = reportBuckets(query, context), viewer = viewerOf(context);
      const rows = await scope(context.gymId, tx => coachingAggregate(tx, context.gymId, boundaries, context.clock.now(), viewer));
      const coaches: Data['coaches'] = [], counts = new Map<string, Map<number, { taught: number; covered: number }>>();
      for (const row of rows) {
        let byBucket = counts.get(row.staffProfileId);
        if (!byBucket) {
          coaches.push({ staffProfileId: row.staffProfileId, name: row.name });
          counts.set(row.staffProfileId, byBucket = new Map());
        }
        if (row.bucket !== null) byBucket.set(row.bucket, { taught: row.taught, covered: row.covered });
      }
      const buckets: Data['buckets'] = boundaries.map((bucket, index) => {
        const rowsOf = coaches.map(coach => ({ staffProfileId: coach.staffProfileId,
          ...(counts.get(coach.staffProfileId)!.get(index) ?? { taught: 0, covered: 0 }) }));
        return { ...bucket, coaches: rowsOf, totals: {
          taught: rowsOf.reduce((sum, row) => sum + row.taught, 0), covered: rowsOf.reduce((sum, row) => sum + row.covered, 0) } };
      });
      return { data: { from: query.from, to: query.to, timezone: context.timezone, scope: viewer.scope, coaches, buckets } };
    },
  };
}
