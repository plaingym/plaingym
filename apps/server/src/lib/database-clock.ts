// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- The database's clock as a constant expression: no table, no data.
import { sql } from 'drizzle-orm';

/**
 * The database's clock, read when the statement writes its row (not when its transaction started). Every app process
 * shares it, so two times written under the same row lock compare in the order the lock gave them, whatever the
 * processes' own clocks say. Use it only for times compared that way; everything else takes the injected `Clock`.
 */
export const databaseClock = sql`clock_timestamp()`;
