// SPDX-License-Identifier: AGPL-3.0-only
import { localTime } from '@plaingym/shared/time';
import { CronExpressionParser } from 'cron-parser';

export function validateCron(expression: string): void {
  if (expression.trim().split(/\s+/).length !== 5 || /H/.test(expression))
    throw new Error('Expected a deterministic five-field cron expression');
  CronExpressionParser.parse(expression, { currentDate: new Date('2026-01-01Z'), tz: 'UTC' });
}

/**
 * A repeated wall-clock minute is one occurrence, including during fall-back. The text, `YYYY-MM-DD, HH:MM`, is part of
 * each queued occurrence's idempotency key, so its form must not change: a release that wrote it differently would
 * queue occurrences again.
 */
export function occurrenceKey(time: Date, timezone: string): string {
  const wall = localTime(time, timezone);
  return `${wall.date}, ${wall.time.slice(0, 5)}`;
}

/** Spring-forward occurrences run at the parser's first valid shifted time. */
export function* cronOccurrences(expression: string, timezone: string, after: Date, until: Date): Generator<Date> {
  const interval = CronExpressionParser.parse(expression, { currentDate: after, tz: timezone });
  while (true) {
    const next = interval.next().toDate();
    if (next > until) return;
    yield next;
  }
}
