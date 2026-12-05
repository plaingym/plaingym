// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, exists, gt } from 'drizzle-orm';
import type { z } from '@hono/zod-openapi';
import { classCoverRequests, classSessions, forGym } from '@plaingym/db';
import { AppError, canStaff } from '@plaingym/shared';
import { extensionDashboardWidgetSchema } from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import type { DashboardWidgetProvider } from '../../core/interfaces/extensions.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { currentFormattingLocale } from '../../core/language.js';

export const coverRequestsWidgetId = 'schedule.cover-requests';
const shown = 20;

/** A class's start in the gym's zone, formatted for the request. English with no country reads as `2026-03-10 22:00`. */
function classTime(timeZone: string): (instant: Date) => string {
  const locale = currentFormattingLocale();
  if (locale !== 'en') {
    const format = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' });
    return (instant) => format.format(instant);
  }
  const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return (instant) => `${localDate(instant, timeZone)} ${time.format(instant)}`;
}

/** Open cover requests for scheduled classes that haven't started, soonest first, each linking to its class on the
 * schedule. Only staff with `schedule.manage` run its reads; with no request waiting it returns null. After the
 * settings read for the timezone, one statement in one gym scope finds the shortlist and counts every waiting
 * request (a scalar subquery). */
export function createCoverRequestsProvider(options: { settings: Pick<GymSettingsAccessor, 'get'>; scope?: typeof forGym }):
DashboardWidgetProvider<z.infer<typeof extensionDashboardWidgetSchema>> {
  const scope = options.scope ?? forGym;
  return { id: coverRequestsWidgetId, permission: 'schedule.manage', order: 45, schema: extensionDashboardWidgetSchema,
    async read(context) {
      if (!canStaff(context.roles, 'schedule.manage')) throw new AppError('forbidden', 'Access denied');
      const { timezone } = await options.settings.get(context.gymId);
      const startsOn = classTime(timezone);
      const session = and(eq(classSessions.gymId, classCoverRequests.gymId), eq(classSessions.id, classCoverRequests.sessionId));
      const rows = await scope(context.gymId, tx => {
        const waiting = and(eq(classCoverRequests.status, 'open'), exists(tx.select({ id: classSessions.id }).from(classSessions)
          .where(and(session, eq(classSessions.status, 'scheduled'), gt(classSessions.startsAt, context.clock.now())))));
        // In the count's subquery, `class_cover_requests` names that subquery's own row, so each counted request is checked.
        const total = tx.$count(classCoverRequests, waiting);
        return tx.select({ sessionId: classSessions.id, name: classSessions.name, startsAt: classSessions.startsAt, total })
          .from(classCoverRequests).innerJoin(classSessions, session).where(waiting)
          .orderBy(asc(classSessions.startsAt), asc(classSessions.id)).limit(shown);
      });
      const count = rows[0]?.total ?? 0;
      if (!count) return null;
      return { id: coverRequestsWidgetId, titleKey: 'schedule/schedule:coverTile.title', status: 'ready' as const, kind: 'count' as const,
        count, items: rows.map(row => ({
          label: `${row.name} · ${startsOn(row.startsAt)}`.slice(0, 200),
          href: `/admin/schedule?session=${row.sessionId}` })) };
    },
  };
}
