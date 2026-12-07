// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createTranslator } from '@plaingym/shared';
import { createLeaderboardQuery, weekDays, type Leaderboard, type LeaderboardTotals } from './leaderboard.js';
import { leaderboardPage } from './leaderboard.page.js';
import { pulseBoard } from './leaderboard.pulse.js';
import linkMessages from '../../../../../locales/en/displays/link.json' with { type: 'json' };
import messages from '../../../../../locales/en/displays/leaderboard.json' with { type: 'json' };

const t = createTranslator({ 'displays/link': linkMessages, 'displays/leaderboard': messages });
const days = weekDays('2026-11-30');
// Wednesday 2 December, with a named member on the board that Gym pulse must not show.
const board = (totals: LeaderboardTotals, today = 2): Leaderboard => ({ weekStart: days[0]!, weekEnd: days[6]!, days, today: days[today]!,
  entries: [{ place: 1, firstName: 'Rosalind', lastInitial: 'Q', initials: 'RQ', count: 3, days: [1, 1, 1, 0, 0, 0, 0],
    photo: '/display/token/leaderboard/photos/a-photo-reference' }], totals });
const draw = (value: Leaderboard) => String(pulseBoard({ board: value, t, locale: 'en' }));
const week: LeaderboardTotals = { thisWeek: [20, 10, 5, 0, 0, 0, 0], lastWeek: [10, 40, 0, 8, 12, 4, 2], lastWeekToDate: 50 };

const number = (value: string | undefined) => value === undefined ? null : Number(value);
/** Each day's column: its numbers, and its bar and marker as drawn. */
const columns = (html: string) => [...html.matchAll(/<li class="[^"]*" data-day="([^"]+)"([^>]*)>([\s\S]*?)<\/li>/g)].map(([, date, attributes, inner]) => ({
  date: date!,
  count: number(/data-count="(\d+)"/.exec(attributes!)?.[1]),
  lastWeek: number(/data-last-week="(\d+)"/.exec(attributes!)?.[1]),
  toCome: attributes!.includes('data-to-come'),
  today: attributes!.includes('data-today'),
  shown: /data-number="">([^<]*)</.exec(inner!)![1]!.trim(),
  bar: /<rect [^>]*>/.exec(inner!)?.[0] ?? null,
  barHeight: number(/<rect [^>]*height="([\d.]+)%"/.exec(inner!)?.[1]),
  marker: number(/<line [^>]*y1="([\d.]+)%"/.exec(inner!)?.[1]),
  label: inner!.slice(inner!.indexOf('</svg>')).replace(/<[^>]+>/g, ' ').trim().replace(/\s+/g, ' '),
}));
/** The words the summary above the columns shows. */
const summary = (html: string) => /data-summary="">([\s\S]*?)<div aria-hidden="true"/.exec(html)![1]!.replace(/<[^>]+>/g, '|').split('|').filter(Boolean);
const textLines = (html: string) => [...(/<ul class="sr-only"[^>]*>([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? '').matchAll(/<li>([^<]*)<\/li>/g)]
  .map((line) => line[1]);

describe('the Gym pulse board', () => {
  it('names no member', () => {
    const html = draw(board(week));
    for (const named of ['Rosalind', 'RQ', 'a-photo-reference', 'data-avatar', 'data-place', '<img']) expect(html, named).not.toContain(named);
  });
  it('heads the week so far against last week up to the same point', () => {
    expect(summary(draw(board(week)))).toEqual(['This week so far', '35 check-ins', 'Last week by this time', '50 check-ins',
      '15 check-ins fewer than last week by this time']);
  });
  it.each([
    [36, '1 check-in fewer than last week by this time'], [35, 'Level with last week by this time'],
    [34, '1 check-in more than last week by this time'], [20, '15 check-ins more than last week by this time'],
    [0, '35 check-ins more than last week by this time'],
  ])('compares 35 check-ins with %i at this point last week', (lastWeekToDate, words) => {
    expect(summary(draw(board({ ...week, lastWeekToDate }))).at(-1)).toBe(words);
  });
  it('draws a column for each day on one scale, with last week\'s same day as a marker and days to come empty', () => {
    const drawn = columns(draw(board(week)));
    expect(drawn.map((column) => column.date)).toEqual(days);
    expect(drawn.map((column) => column.count)).toEqual([20, 10, 5, null, null, null, null]);
    expect(drawn.map((column) => column.shown)).toEqual(['20', '10', '5', '', '', '', '']);
    expect(drawn.map((column) => column.toCome)).toEqual([false, false, false, true, true, true, true]);
    // 40, last week's Tuesday, is the tallest value of either week.
    expect(drawn.map((column) => column.barHeight)).toEqual([50, 25, 12.5, null, null, null, null]);
    expect(drawn.map((column) => column.lastWeek)).toEqual(week.lastWeek);
    expect(drawn.map((column) => column.marker)).toEqual([75, 0, 100, 80, 70, 90, 95]);
  });
  it.each([['en', '4,321'], ['pt-BR', '4.321']])('writes a column\'s number in the board\'s formats (%s)', (locale, shown) => {
    const html = String(pulseBoard({ board: board({ ...week, thisWeek: [4321, 10, 5, 0, 0, 0, 0] }), t, locale }));
    expect(columns(html)[0]!.shown).toBe(shown);
  });
  it('marks today as partial', () => {
    const html = draw(board(week)), drawn = columns(html);
    expect(drawn.map((column) => column.today)).toEqual([false, false, true, false, false, false, false]);
    expect(drawn.map((column) => column.label)).toEqual(['Mon', 'Tue', 'Wed so far', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(drawn[2]!.bar).toContain('stroke-dasharray');
    expect(drawn[2]!.bar).toContain('fill-primary/40');
    expect(drawn[0]!.bar).not.toContain('stroke-dasharray');
    expect(html).toContain('Today, so far');
  });
  it('keeps a quiet day\'s bar visible beside a very busy one', () => {
    const drawn = columns(draw(board({ thisWeek: [1, 900, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 0], lastWeekToDate: 0 })));
    expect(drawn.map((column) => column.barHeight)).toEqual([1.5, 100, null, null, null, null, null]);
  });
  it('gives every number in text, and hides the drawn columns from screen readers', () => {
    const html = draw(board(week));
    expect(textLines(html)).toEqual([
      'Monday: 20 check-ins; last week: 10 check-ins', 'Tuesday: 10 check-ins; last week: 40 check-ins',
      'Wednesday (today, so far): 5 check-ins; last week: 0 check-ins', 'Thursday: still to come; last week: 8 check-ins',
      'Friday: still to come; last week: 12 check-ins', 'Saturday: still to come; last week: 4 check-ins',
      'Sunday: still to come; last week: 2 check-ins',
    ]);
    expect(html).toContain('aria-label="Check-ins each day"');
    // The summary is read as it stands; the columns and their legend are not.
    const hidden = html.indexOf('aria-hidden="true"');
    expect(html.indexOf('data-comparison')).toBeLessThan(hidden);
    expect(html.indexOf('data-day=')).toBeGreaterThan(hidden);
    expect(html.indexOf('class="sr-only"')).toBeGreaterThan(html.indexOf('data-legend'));
  });
  it('with no check-ins last week, says so and draws no comparison or markers', () => {
    const html = draw(board({ thisWeek: [4, 2, 1, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 0], lastWeekToDate: 0 }));
    expect(summary(html)).toEqual(['This week so far', '7 check-ins', 'No check-ins last week to compare with.']);
    expect(html).not.toContain('data-marker');
    expect(html).not.toContain('Last week, same day');
    expect(columns(html).map((column) => column.barHeight)).toEqual([100, 50, 25, null, null, null, null]);
    expect(textLines(html)[0]).toBe('Monday: 4 check-ins; last week: 0 check-ins');
  });
  it('still compares when last week\'s check-ins all came after this point in the week', () => {
    const html = draw(board({ thisWeek: [3, 0, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 6, 0], lastWeekToDate: 0 }, 0));
    expect(summary(html)).toEqual(['This week so far', '3 check-ins', 'Last week by this time', '0 check-ins',
      '3 check-ins more than last week by this time']);
    expect(html.match(/data-marker/g)).toHaveLength(7);
  });
  it('draws a week with no check-ins at all as zeros, without asking for members', () => {
    const empty = { ...board({ thisWeek: [0, 0, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 0], lastWeekToDate: 0 }), entries: [] };
    const html = draw(empty);
    expect(summary(html)).toEqual(['This week so far', '0 check-ins', 'No check-ins last week to compare with.']);
    expect(columns(html).map((column) => column.shown)).toEqual(['0', '0', '0', '', '', '', '']);
    expect(html).not.toContain('<rect');
    expect(html).not.toContain('members');
  });
  it('sets no inline style, which the display pages\' policy would block', () => {
    expect(draw(board(week))).not.toContain('style=');
  });
});

describe('the Gym pulse board from the gym\'s check-ins', () => {
  const timezone = 'America/Los_Angeles', db = useTestDatabase(), factory = createFactories(db);
  const query = createLeaderboardQuery({ scope: db.forGym });
  const now = new Date('2026-12-02T20:00:00Z'); // Wednesday 12:00 in Los Angeles
  async function gym() {
    const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym', timezone });
    return gymId;
  }
  async function member(gymId: string, firstName: string, times: readonly string[], fields: Record<string, unknown> = {}) {
    const householdId = String((await factory('households', gymId)).id);
    const id = String((await factory('members', gymId, { status: 'active', dateOfBirth: '1990-05-01', firstName, lastName: 'Secretname',
      householdId, ...fields })).id);
    for (const occurredAt of times) await factory('attendances', gymId, { memberId: id, occurredAt: new Date(occurredAt), source: 'kiosk' });
    return { id, householdId };
  }
  const page = (value: Leaderboard) => leaderboardPage({ gymName: 'Harbour Gym', board: value, path: '/display/token/leaderboard', t,
    style: 'pulse', draw: pulseBoard });

  it('shows the totals the query counts, hidden and under-18 members included, and names none of them', async () => {
    const gymId = await gym();
    const people = [
      await member(gymId, 'Rosalind', ['2026-11-30T17:00:00Z', '2026-11-30T18:00:00Z', '2026-11-23T17:00:00Z']),
      await member(gymId, 'Hildegard', ['2026-12-01T17:00:00Z', '2026-11-25T19:00:00Z'], { leaderboardHidden: true }),
      await member(gymId, 'Thaddeus', ['2026-12-02T17:00:00Z', '2026-11-25T21:00:00Z'], { dateOfBirth: '2012-01-01' }),
    ];
    const result = await query(gymId, timezone, { includeMinors: true, now });
    expect(result.entries.map((entry) => entry.firstName)).toEqual(['Rosalind', 'Thaddeus']);
    expect(result.totals).toEqual({ thisWeek: [2, 1, 1, 0, 0, 0, 0], lastWeek: [1, 0, 2, 0, 0, 0, 0], lastWeekToDate: 2 });
    const html = page(result);
    expect(html).toContain('data-board="pulse"');
    expect(summary(html.slice(html.indexOf('data-board=')))).toEqual(['This week so far', '4 check-ins', 'Last week by this time',
      '2 check-ins', '2 check-ins more than last week by this time']);
    expect(columns(html).map((column) => column.count)).toEqual([2, 1, 1, null, null, null, null]);
    expect(columns(html).map((column) => column.lastWeek)).toEqual([1, 0, 2, 0, 0, 0, 0]);
    for (const named of ['Rosalind', 'Hildegard', 'Thaddeus', 'Secretname', ...people.flatMap((person) => [person.id, person.householdId])])
      expect(html, named).not.toContain(named);
  });
  it('handles a gym with no check-ins last week, and never counts another gym\'s', async () => {
    const gymId = await gym(), other = await gym();
    await member(gymId, 'Rosalind', ['2026-12-01T17:00:00Z']);
    await member(other, 'Thaddeus', ['2026-11-23T17:00:00Z', '2026-12-01T17:00:00Z', '2026-12-02T17:00:00Z']);
    const html = page(await query(gymId, timezone, { includeMinors: false, now }));
    expect(html).toContain('No check-ins last week to compare with.');
    expect(html).not.toContain('data-marker');
    expect(columns(html).map((column) => column.count)).toEqual([0, 1, 0, null, null, null, null]);
  });
});
