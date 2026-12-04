// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import type { Leaderboard, LeaderboardEntry } from './leaderboard.js';
import { leaderboardPage } from './leaderboard.page.js';
import { raceBoard, runningTotals } from './leaderboard.race.js';
import linkMessages from '../../../../../locales/en/displays/link.json' with { type: 'json' };
import messages from '../../../../../locales/en/displays/leaderboard.json' with { type: 'json' };

const t = createTranslator({ 'displays/link': linkMessages, 'displays/leaderboard': messages });
const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
const entry = (place: number, firstName: string, week: number[], photo: string | null = null): LeaderboardEntry => ({
  place, firstName, lastInitial: 'B', initials: firstName[0] + 'B', count: week.reduce((sum, count) => sum + count, 0),
  days: days.map((_, index) => week[index] ?? 0), photo });
const board = (entries: LeaderboardEntry[], today = days[2]!): Leaderboard => ({ weekStart: days[0]!, weekEnd: days[6]!, days, today, entries,
  totals: { thisWeek: [0, 0, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 0], lastWeekToDate: 0 } });
const page = (value: Leaderboard) => leaderboardPage({ gymName: 'Harbour Gym', board: value, path: '/display/token/leaderboard', t,
  style: 'race', draw: raceBoard });
/** One attribute's values, in page order. */
const values = (html: string, name: string) => [...html.matchAll(new RegExp(` ${name}="([^"]*)"`, 'g'))].map((match) => match[1]);
const widths = (html: string) => [...html.matchAll(/<rect data-race-bar="" width="([^"]*)"/g)].map((match) => match[1]);
/** The week strip's days: each one's name, whether it is marked as the day shown, and whether it is still to come. */
const strip = (html: string) => [...html.matchAll(/<li data-race-day="\d"( data-race-current="")? class="([^"]*)">([^<]*)</g)]
  .map((match) => ({ day: match[3], current: Boolean(match[1]), toCome: match[2]!.includes('border-dashed') }));
const spoken = (html: string) => [.../<ul class="sr-only"[^>]*data-chart-text="">(.*?)<\/ul>/.exec(html)![1]!.matchAll(/<li>([^<]*)<\/li>/g)]
  .map((match) => match[1]);

const week = board([entry(1, 'Ana', [2, 0, 2]), entry(2, 'Ben', [1, 1, 0]), entry(2, 'Cal', [0, 0, 2])]);

describe('the Race board', () => {
  it('counts a member\'s check-ins so far at the end of each day up to today', () => {
    expect(runningTotals([2, 0, 1, 0, 0, 0, 0], 2)).toEqual([2, 2, 3]);
    expect(runningTotals([4, 0, 0, 0, 0, 0, 0], 0)).toEqual([4]);
    expect(runningTotals([1, 1, 1, 1, 1, 1, 1], 6)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
  it('draws each place with a bar on the leader\'s scale, ties sharing a place and a length', () => {
    const html = page(week);
    expect(html).toContain('data-board="race"');
    expect(values(html, 'data-place')).toEqual(['1', '2', '2']);
    expect(widths(html)).toEqual(['100%', '50%', '50%']);
    expect(values(html, 'data-race-totals')).toEqual(['2,2,4', '1,2,2', '0,0,2']);
    expect(values(html, 'data-race-days')).toEqual(['3']);
    expect(values(html, 'data-race-most')).toEqual(['4']);
    expect(html).toMatch(/data-place="1".*data-avatar=""[^>]*>AB<.*Ana B\..*4 check-ins.*data-place="2".*Ben B\..*2 check-ins.*data-place="2".*Cal B\..*2 check-ins/s);
    // The page's policy allows no inline style, so nothing may rely on one.
    expect(html).not.toContain(' style=');
  });
  it('shows the week\'s days above the bars, today marked and the days to come set apart', () => {
    expect(strip(page(week))).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      .map((day, index) => ({ day, current: index === 2, toCome: index > 2 })));
    const monday = page(board([entry(1, 'Ana', [1])], days[0]));
    expect(values(monday, 'data-race-days')).toEqual(['1']);
    expect(values(monday, 'data-race-totals')).toEqual(['1']);
    const sunday = page(board([entry(1, 'Ana', [1, 0, 0, 0, 0, 0, 1])], days[6]));
    expect(values(sunday, 'data-race-totals')).toEqual(['1,1,1,1,1,1,2']);
    expect(strip(sunday).map((day) => day.current)).toEqual([false, false, false, false, false, false, true]);
  });
  it('hides the chart from screen readers and gives each place\'s check-ins, in total and by day, as text', () => {
    const html = page(week);
    expect(html).toMatch(/<div class="[^"]*" aria-hidden="true" data-race=""/);
    expect(spoken(html)).toEqual([
      'Place 1: Ana B., 4 check-ins. By day: Monday: 2 check-ins, Tuesday: 0 check-ins, Wednesday: 2 check-ins',
      'Place 2: Ben B., 2 check-ins. By day: Monday: 1 check-in, Tuesday: 1 check-in, Wednesday: 0 check-ins',
      'Place 2: Cal B., 2 check-ins. By day: Monday: 0 check-ins, Tuesday: 0 check-ins, Wednesday: 2 check-ins',
    ]);
  });
  it('ends each bar and sets their scale by the days a replay adds up', () => {
    // The query's counts are the sums of their days. This count is made to differ, to show the bars follow the days.
    const html = page(board([{ ...entry(1, 'Ana', [2, 0, 3]), count: 4 }, entry(2, 'Ben', [1, 1, 0])]));
    expect(values(html, 'data-race-totals')).toEqual(['2,2,5', '1,2,2']);
    expect(values(html, 'data-race-most')).toEqual(['5']);
    expect(widths(html)).toEqual(['100%', '40%']);
  });
  it('keys each row by the name it shows, never by a member ID, a photo or anything else', () => {
    const photo = '/display/token/leaderboard/photos/c2VjcmV0LXJlZmVyZW5jZQ';
    const person = { ...entry(1, 'Ana', [1], photo), memberId: '0193aaaa-bbbb-7ccc-8ddd-eeeeffff0001' };
    const html = page(board([person, entry(1, 'Ana', [0, 1])]));
    expect(values(html, 'data-move-key')).toEqual(['Ana B.', 'Ana B.']);
    expect(html).not.toContain(person.memberId);
    expect(html).toContain(`<img src="${photo}"`);
  });
  it('says there are no check-ins yet in an empty week, with no chart', () => {
    const html = page(board([]));
    expect(html).toContain('No check-ins yet this week');
    for (const absent of ['data-race', 'data-place', 'data-move-key', 'data-chart-text']) expect(html).not.toContain(absent);
  });
});
