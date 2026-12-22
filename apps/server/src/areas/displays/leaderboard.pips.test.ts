// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { placesOf, type Leaderboard } from './leaderboard.js';
import { leaderboardPage } from './leaderboard.page.js';
import { pipsBoard } from './leaderboard.pips.js';
import linkMessages from '../../../../../locales/en/displays/link.json' with { type: 'json' };
import messages from '../../../../../locales/en/displays/leaderboard.json' with { type: 'json' };

const t = createTranslator({ 'displays/link': linkMessages, 'displays/leaderboard': messages });
const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
/** A week up to Wednesday with one member for each [Monday, Tuesday, Wednesday] of check-ins, most first. */
function week(...members: (readonly [number, number, number])[]): Leaderboard {
  const counts = members.map((counted) => counted[0] + counted[1] + counted[2]), places = placesOf(counts);
  const names = ['Ada', 'Ben', 'Cal', 'Dee', 'Eli'];
  return { weekStart: days[0]!, weekEnd: days[6]!, days, today: days[2]!,
    entries: members.map((counted, index) => ({ place: places[index]!, firstName: names[index]!, lastInitial: 'Z', initials: names[index]![0] + 'Z',
      count: counts[index]!, days: [...counted, 0, 0, 0, 0], photo: null })),
    totals: { thisWeek: [0, 0, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 0], lastWeekToDate: 0 } };
}
function draw(board: Leaderboard) {
  document.body.innerHTML = String(pipsBoard({ board, t, locale: 'en' }));
  return document.body;
}
/** Each row's place, dots in order ("." for an earlier day, "T" for today) and text. */
const rows = (body: Element) => [...body.querySelectorAll('li[data-place]')].map((row) => [row.getAttribute('data-place'),
  [...row.querySelectorAll('[data-pip]')].map((dot) => dot.getAttribute('data-pip') === 'today' ? 'T' : '.').join(''), row.textContent]);
const spoken = (body: Element) => [...body.querySelectorAll('[data-chart-text] li')].map((line) => line.textContent);

describe('the Pips board', () => {
  it('draws a dot for every check-in of the week, today\'s marked', () => {
    const body = draw(week([2, 1, 2], [3, 1, 0], [0, 0, 1]));
    expect(rows(body)).toEqual([['1', '...TT', '1.AZAda Z.5 check-ins'], ['2', '....', '2.BZBen Z.4 check-ins'], ['3', 'T', '3.CZCal Z.1 check-in']]);
    const [earlier, today] = [body.querySelector('li [data-pip=""]')!, body.querySelector('li [data-pip="today"]')!];
    expect(today.className).toContain('outline-primary');
    expect(earlier.className).not.toContain('outline');
    for (const dot of [earlier, today]) expect(dot.className).toContain('bg-primary');
    expect(body.innerHTML).not.toMatch(/amber|slate|orange|style=/);
  });
  it('keeps every dot in forced colours, which drop background colours', () => {
    const dotsDrawn = [...draw(week([2, 0, 1])).querySelectorAll('[data-pip]')];
    expect(dotsDrawn).toHaveLength(4);
    for (const dot of dotsDrawn) expect(dot.className).toContain('forced-colors:bg-[CanvasText]');
  });
  it('explains the ring', () => {
    const key = draw(week([1, 0, 0])).querySelector('[data-pips-key]')!;
    expect(key.textContent).toBe('A ringed dot is a check-in from today.');
    expect(key.querySelector('[data-pip="today"]')).not.toBeNull();
  });
  it('marks today by the board\'s date', () => {
    const board = week([2, 1, 2]);
    expect(rows(draw({ ...board, today: days[1]! }))[0]![1]).toBe('..T..');
  });
  it('shares a place after a tie for first and after a three-way tie', () => {
    expect(rows(draw(week([2, 1, 0], [1, 1, 1], [1, 0, 0]))).map((row) => [row[0], row[1]])).toEqual([['1', '...'], ['1', '..T'], ['3', '.']]);
    expect(rows(draw(week([0, 0, 2], [2, 0, 0], [1, 1, 0], [0, 1, 0]))).map((row) => [row[0], row[1]]))
      .toEqual([['1', 'TT'], ['1', '..'], ['1', '..'], ['4', '.']]);
  });
  it('sets the places in two columns on a wide screen, filled down the first', () => {
    for (const [places, rowCount] of [[1, 1], [2, 1], [3, 2], [5, 3]] as const) {
      const list = draw(week(...Array.from({ length: places }, () => [1, 0, 0] as const))).querySelector('ol')!;
      expect(list.classList, String(places)).toContain('lg:grid-flow-col');
      expect(list.classList, String(places)).toContain('lg:grid-cols-2');
      for (const row of list.querySelectorAll('li')) expect(row.classList, String(places)).toContain('lg:in-data-stacked:break-inside-avoid');
      expect([...list.classList].filter((name) => name.startsWith('lg:grid-rows-')), String(places))
        .toEqual([`lg:grid-rows-[${Array.from({ length: rowCount }, () => 'auto').join('_')}]`]);
    }
  });
  it('wraps a long week of dots onto more lines', () => {
    const body = draw(week([12, 11, 10]));
    expect(body.querySelectorAll('li [data-pip]')).toHaveLength(33);
    expect(body.querySelectorAll('li [data-pip="today"]')).toHaveLength(10);
    expect(body.querySelector('[data-pips]')!.className).toContain('flex-wrap');
  });
  it('gives every place, count and today\'s check-ins as text, and hides the drawing from screen readers', () => {
    const body = draw(week([2, 1, 2], [4, 1, 0], [0, 0, 1]));
    expect(body.querySelector('[data-chart]')!.getAttribute('aria-hidden')).toBe('true');
    const list = body.querySelector('[data-chart-text]')!;
    expect(list.closest('[aria-hidden]')).toBeNull();
    expect(list.getAttribute('aria-label')).toBe('Most check-ins this week');
    expect(spoken(body)).toEqual(['Place 1: Ada Z., 5 check-ins, 2 today', 'Place 1: Ben Z., 5 check-ins, 0 today',
      'Place 3: Cal Z., 1 check-in, 1 today']);
  });
  it('says there are no check-ins in an empty week', () => {
    const body = draw(week());
    expect(body.textContent).toContain('No check-ins yet this week');
    expect(body.querySelector('[data-empty]')).not.toBeNull();
    expect(body.querySelector('[data-pip], [data-place], [data-chart-text]')).toBeNull();
  });
  it('is drawn inside the leaderboard page', () => {
    const html = leaderboardPage({ gymName: 'Harbour Gym', board: week([1, 0, 1]), path: '/display/token/leaderboard', t, style: 'pips', draw: pipsBoard });
    expect(html).toMatch(/data-board="pips".*Ada Z\..*data-pip="today"/s);
  });
});
