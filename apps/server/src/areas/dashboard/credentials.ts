// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import type { z } from '@hono/zod-openapi';
import { credentialSettings, forGym } from '@plaingym/db';
import { AppError, canStaff } from '@plaingym/shared';
import { matDashboardWidgetSchema } from '@plaingym/shared/contracts';
import type { DashboardWidgetProvider } from '../../core/interfaces/extensions.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { credentialDay } from '../credentials/state.js';
import { readCredentialStandings } from '../reports/credentials.query.js';

export const credentialsWidgetId = 'credentials';

/**
 * The credentials tile, shown only while the gym has turned it on: how many holders and types need action (expiring,
 * expired, missing among active or frozen members or current staff, waiting for review), each state linking to the filtered Credentials
 * report. It counts what that report lists for the reader, so restricted types count only with `credentials.restricted`.
 * Like that report it needs only `credentials.read`, so front desk sees it too.
 */
export function createCredentialsTileProvider(options: { settings: Pick<GymSettingsAccessor, 'get'>; scope?: typeof forGym }):
DashboardWidgetProvider<z.infer<typeof matDashboardWidgetSchema>> {
  const scope = options.scope ?? forGym;
  return { id: credentialsWidgetId, permission: 'credentials.read', order: 40, schema: matDashboardWidgetSchema,
    async read(context) {
      if (!canStaff(context.roles, 'credentials.read')) throw new AppError('forbidden', 'Access denied');
      const today = credentialDay(context.clock.now(), (await options.settings.get(context.gymId)).timezone);
      const includeRestricted = canStaff(context.roles, 'credentials.restricted');
      const states = await scope(context.gymId, async tx => {
        const [settings] = await tx.select({ on: credentialSettings.dashboardTile }).from(credentialSettings)
          .where(eq(credentialSettings.gymId, context.gymId));
        if (!settings?.on) return null;
        const counts = { expiring: 0, expired: 0, missing: 0, pending: 0 };
        for (const row of (await readCredentialStandings(tx, { gymId: context.gymId, today, includeRestricted }))!.rows)
          if (row.state !== 'current') counts[row.state]++;
        return counts;
      });
      if (!states) return null;
      return { id: credentialsWidgetId, titleKey: 'reports/credentials:tile.title', status: 'ready' as const,
        count: states.expiring + states.expired + states.missing + states.pending, states };
    },
  };
}
