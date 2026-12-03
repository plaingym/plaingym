// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createTranslator } from '@plaingym/shared';
import { createLeaderboardQuery, weekDays, type Leaderboard, type LeaderboardEntry } from './leaderboard.js';
import { leaderboardPage } from './leaderboard.page.js';
import { shadeLevel, weekGridBoard } from './leaderboard.week-grid.js';
import linkMessages from '../../../../../locales/en/displays/link.json' with { type: 'json' };
import messages from '../../../../../locales/en/displays/leaderboard.json' with { type: 'json' };

const t = createTranslator({ 'displays/link': linkMessages, 'displays/leaderboard': messages });
const days = weekDays('2026-11-30');
const entry = (place: number, firstName: string, perDay: readonly number[]): LeaderboardEntry => ({ place, firstName, lastInitial: 'S',
  initials: firstName[0] + 'S', count: perDay.reduce((total, value) => total + value, 0), days: perDay, photo: null });
const board = (entries: readonly LeaderboardEntry[], today = 2): Leaderboard => ({ weekStart: days[0]!, weekEnd: days[6]!, days,
  today: days[today]!, entries, totals: { thisWeek: [0, 0, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 0], lastWeekToDate: 0 } });
const draw = (value: Leaderboard) => String(weekGridBoard({ board: value, t, locale: 'en' }));

/** Each member row of the drawn grid: its place and its day cells in order. */
const rows = (html: string) => [...html.matchAll(/<li data-place="(\d+)"[\s\S]*?<\/li>/g)].map((row) => ({
  html: row[0], place: Number(row[1]),
  cells: [...row[0].matchAll(/<span class="([^"]*)" data-day="([^"]+)" (?:data-count="(\d+)"|data-to-come="")/g)]
    .map(([, look, date, count]) => ({ look: look!, date: date!, count: count === undefined ? null : Number(count) })),
}));
/** The lines of the board's text version. */
const textLines = (html: string) => [...(/<ul class="sr-only"[^>]*>([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? '').matchAll(/<li>([^<]*)<\/li>/g)]
  .map((line) => line[1]);

// Wednesday 2 December: Ana leads, Ben and Cal tie.
const week = board([entry(1, 'Ana', [3, 0, 2, 0, 0, 0, 0]), entry(2, 'Ben', [1, 1, 0, 0, 0, 0, 0]), entry(2, 'Cal', [0, 2, 0, 0, 0, 0, 0])]);

describe('the Week grid board', () => {
  it('shades a day further for each check-in up to three', () => {
    expect([0, 1, 2, 3, 4, 12].map(shadeLevel)).toEqual([0, 1, 2, 3, 3, 3]);
  });
  it('draws a row for each place, ties sharing it, with a cell for each day shaded by that day\'s check-ins', () => {
    const drawn = rows(draw(week));
    expect(drawn.map((row) => row.place)).toEqual([1, 2, 2]);
    for (const row of drawn) expect(row.cells.map((cell) => cell.date)).toEqual(days);
    expect(drawn.map((row) => row.cells.slice(0, 3).map((cell) => cell.count))).toEqual([[3, 0, 2], [1, 1, 0], [0, 2, 0]]);
    const shade = (look: string) => /bg-(?:border|primary)(?:\/\d+)?(?= |$)/.exec(look)?.[0];
    expect(drawn.map((row) => row.cells.slice(0, 3).map((cell) => shade(cell.look)))).toEqual([
      ['bg-primary', 'bg-border/25', 'bg-primary/75'], ['bg-primary/50', 'bg-primary/50', 'bg-border/25'],
      ['bg-border/25', 'bg-primary/75', 'bg-border/25']]);
    expect(drawn[0]!.html).toMatch(/data-avatar=""[^>]*>AS<[\s\S]*Ana S\.[\s\S]*5 check-ins/);
    expect(drawn[2]!.html).toMatch(/Cal S\.[\s\S]*2 check-ins/);
  });
  it('outlines Thursday to Sunday on a Wednesday, and marks Wednesday as today', () => {
    const html = draw(week);
    for (const row of rows(html)) {
      expect(row.cells.slice(0, 3).every((cell) => cell.count !== null && !cell.look.includes('border-dashed'))).toBe(true);
      for (const cell of row.cells.slice(3)) {
        expect(cell.count).toBeNull();
        expect(cell.look).toContain('border-2 border-dashed');
        expect(cell.look).not.toContain('bg-');
      }
    }
    const header = /<div class="[^"]*" data-weekdays="">([\s\S]*?)<\/div>/.exec(html)![1]!;
    expect([...header.matchAll(/>([^<>]+)<\/span>/g)].map((name) => name[1])).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(header).toMatch(/data-today="">Wed</);
    expect(header.match(/data-today/g)).toHaveLength(1);
  });
  it('outlines six days on a Monday and none on a Sunday', () => {
    const toCome = (today: number) => rows(draw(board([entry(1, 'Ana', [1, 0, 0, 0, 0, 0, 0])], today)))[0]!.cells
      .filter((cell) => cell.count === null).length;
    expect(toCome(0)).toBe(6);
    expect(toCome(6)).toBe(0);
  });
  it('gives every number in its text version, and hides the drawn grid from screen readers', () => {
    const html = draw(week);
    const rest = 'Thursday: still to come, Friday: still to come, Saturday: still to come, Sunday: still to come';
    expect(textLines(html)).toEqual([
      'Place 1: Ana S., 5 check-ins. Monday: 3 check-ins, Tuesday: 0 check-ins, Wednesday (today): 2 check-ins, ' + rest,
      'Place 2: Ben S., 2 check-ins. Monday: 1 check-in, Tuesday: 1 check-in, Wednesday (today): 0 check-ins, ' + rest,
      'Place 2: Cal S., 2 check-ins. Monday: 0 check-ins, Tuesday: 2 check-ins, Wednesday (today): 0 check-ins, ' + rest,
    ]);
    expect(html).toContain('aria-label="Most check-ins this week"');
    expect(html).toMatch(/^<div><div aria-hidden="true"/);
    expect(html.indexOf('class="sr-only"')).toBeGreaterThan(html.lastIndexOf('data-day='));
  });
  it('says what the shades and the outline mean', () => {
    const legend = /data-legend="">([\s\S]*?)<\/ul>/.exec(draw(week))![1]!;
    expect(legend.replace(/<[^>]+>/g, '|').split('|').filter(Boolean)).toEqual(['Check-ins in a day', '0', '1', '2', '3 or more', 'Still to come']);
  });
  it('says there are no check-ins in an empty week', () => {
    const html = draw(board([]));
    expect(html).toContain('No check-ins yet this week');
    expect(html).not.toContain('data-day');
    expect(html).not.toContain('data-place');
  });
  it('sets no inline style, which the display pages\' policy would block', () => {
    expect(draw(week)).not.toContain('style=');
  });
});

describe('the Week grid board from the week\'s check-ins', () => {
  const timezone = 'America/Los_Angeles', db = useTestDatabase(), factory = createFactories(db);
  const query = createLeaderboardQuery({ scope: db.forGym });
  async function gym() {
    const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym', timezone });
    return gymId;
  }
  async function member(gymId: string, firstName: string, times: readonly string[]) {
    const householdId = String((await factory('households', gymId)).id);
    const { id } = await factory('members', gymId, { status: 'active', dateOfBirth: '1990-05-01', firstName, lastName: 'Stone', householdId });
    for (const occurredAt of times) await factory('attendances', gymId, { memberId: String(id), occurredAt: new Date(occurredAt), source: 'kiosk' });
  }
  const page = (value: Leaderboard) => leaderboardPage({ gymName: 'Harbour Gym', board: value, path: '/display/token/leaderboard', t,
    style: 'week_grid', draw: weekGridBoard });

  it('puts each check-in on the gym\'s local day, ties sharing a place, and outlines the days after Wednesday', async () => {
    const gymId = await gym();
    await member(gymId, 'Ana', ['2026-11-30T17:00:00Z', '2026-12-01T07:30:00Z', '2026-12-02T17:00:00Z']); // Mon, Mon 23:30, Wed
    await member(gymId, 'Ben', ['2026-12-01T17:00:00Z', '2026-12-02T18:00:00Z']);
    await member(gymId, 'Cal', ['2026-11-30T18:00:00Z', '2026-12-01T18:00:00Z']);
    const html = page(await query(gymId, timezone, { includeMinors: false, now: new Date('2026-12-02T20:00:00Z') }));
    expect(html).toContain('data-board="week_grid"');
    const drawn = rows(html);
    expect(drawn.map((row) => row.place)).toEqual([1, 2, 2]);
    expect(drawn.map((row) => row.cells.map((cell) => cell.count))).toEqual([
      [2, 0, 1, null, null, null, null], [0, 1, 1, null, null, null, null], [1, 1, 0, null, null, null, null]]);
    expect(html).not.toContain('Stone');
  });
  it('draws the empty week of a gym nobody has checked in to', async () => {
    const gymId = await gym();
    await member(gymId, 'Ana', ['2026-11-29T17:00:00Z']); // last week's Sunday
    const html = page(await query(gymId, timezone, { includeMinors: false, now: new Date('2026-12-02T20:00:00Z') }));
    expect(html).toContain('No check-ins yet this week');
    expect(html).not.toContain('Ana');
  });
});
