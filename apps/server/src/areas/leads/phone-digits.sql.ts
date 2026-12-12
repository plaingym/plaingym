// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- One parameter-free expression over the gym-owned members.phone column.
import { sql } from 'drizzle-orm';
import { members } from '@plaingym/db';

/** A member's phone as typed, reduced to its digits, for numbers with no E.164 form; null without a phone. */
export const phoneDigits = sql<string | null>`regexp_replace(${members.phone}, '[^0-9]', '', 'g')`;
