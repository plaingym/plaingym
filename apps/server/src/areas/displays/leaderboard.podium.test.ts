// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { placesOf, type Leaderboard } from './leaderboard.js';
import { leaderboardPage } from './leaderboard.page.js';
import { isLongName, podiumBoard } from './leaderboard.podium.js';
import linkMessages from '../../../../../locales/en/displays/link.json' with { type: 'json' };
import messages from '../../../../../locales/en/displays/leaderboard.json' with { type: 'json' };

const t = createTranslator({ 'displays/link': linkMessages, 'displays/leaderboard': messages });
const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
/** A week up to Wednesday with one member for each count, most first, named Ada, Ben, Cal and so on. */
function week(...counts: number[]): Leaderboard {
  const places = placesOf(counts), names = ['Ada', 'Ben', 'Cal', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jon'];
  return { weekStart: days[0]!, weekEnd: days[6]!, days, today: days[2]!,
    entries: counts.map((count, index) => ({ place: places[index]!, firstName: names[index]!, lastInitial: 'Z', initials: names[index]![0] + 'Z',
      count, days: [count, 0, 0, 0, 0, 0, 0], photo: null })),
    totals: { thisWeek: [0, 0, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 0], lastWeekToDate: 0 } };
}
function draw(board: Leaderboard) {
  document.body.innerHTML = String(podiumBoard({ board, t, locale: 'en' }));
  return document.body;
}
const text = (element: Element) => element.textContent;
/** The names standing on each step, by the step's medal, in the order a phone stacks them. */
const steps = (body: Element) => [...body.querySelectorAll('[data-step]')].map((step) => [step.getAttribute('data-medal'),
  [...step.querySelectorAll('li[data-place]')].map((member) => /[A-Z][a-z]+ Z\./.exec(text(member)!)![0])]);
/** Each bar's place and length. */
const bars = (body: Element) => [...body.querySelectorAll('[data-bars] > li')]
  .map((row) => [row.getAttribute('data-place'), row.querySelector('[data-bar]')!.getAttribute('width')]);
const spoken = (body: Element) => [...body.querySelectorAll('[data-chart-text] li')].map(text);

describe('the Podium board', () => {
  it('sets the top three on gold, silver and bronze steps with large avatars, and the places below as bars', () => {
    const body = draw(week(8, 6, 5, 4, 2, 1));
    expect(steps(body)).toEqual([['gold', ['Ada Z.']], ['silver', ['Ben Z.']], ['bronze', ['Cal Z.']]]);
    expect([...body.querySelectorAll('[data-step]')].map((step) => step.lastElementChild!.textContent)).toEqual(['1.', '2.', '3.']);
    for (const avatar of body.querySelectorAll('[data-step] [data-avatar]')) expect(avatar.className).toContain('sm:size-36');
    expect(bars(body)).toEqual([['4', '50%'], ['5', '25%'], ['6', '12.5%']]);
    expect(text(body.querySelector('[data-bars] > li')!)).toBe('4.DZDee Z.4 check-ins');
  });
  it('sets second, first and third side by side on a wide screen', () => {
    const body = draw(week(3, 2, 1));
    expect([...body.querySelectorAll('[data-step]')].map((step) => /lg:order-\d/.exec(step.className)![0]))
      .toEqual(['lg:order-2', 'lg:order-1', 'lg:order-3']);
    expect(body.querySelector('[data-bars]')).toBeNull();
  });
  it('fills two columns of bars on a wide screen, down the first and then the second', () => {
    const rows = (...counts: number[]) => draw(week(...counts)).querySelector('[data-bars]')!.className;
    expect(rows(9, 8, 7, 6)).toContain('lg:grid-rows-[auto]');
    expect(rows(9, 8, 7, 6, 5, 4)).toContain('lg:grid-rows-[auto_auto]');
    expect(rows(10, 9, 8, 7, 6, 5, 4, 3, 2, 1)).toContain('lg:grid-rows-[auto_auto_auto_auto]');
    for (const name of ['grid-cols-1', 'lg:grid-cols-2', 'lg:grid-flow-col']) expect(rows(9, 8, 7, 6)).toContain(name);
    for (const row of draw(week(9, 8, 7, 6)).querySelectorAll('[data-bars] > li')) expect(row.classList).toContain('lg:in-data-stacked:break-inside-avoid');
  });
  it('puts a tie for first on one gold step, with no silver step', () => {
    const body = draw(week(6, 6, 4, 3, 2));
    expect(steps(body)).toEqual([['gold', ['Ada Z.', 'Ben Z.']], ['bronze', ['Cal Z.']]]);
    expect(bars(body)).toEqual([['4', '50%'], ['5', '33.3%']]);
  });
  it('puts a three-way tie on one step, for first or for third', () => {
    let body = draw(week(5, 5, 5, 2));
    expect(steps(body)).toEqual([['gold', ['Ada Z.', 'Ben Z.', 'Cal Z.']]]);
    expect(bars(body)).toEqual([['4', '40%']]);
    body = draw(week(9, 7, 3, 3, 3, 1));
    expect(steps(body)).toEqual([['gold', ['Ada Z.']], ['silver', ['Ben Z.']], ['bronze', ['Cal Z.', 'Dee Z.', 'Eli Z.']]]);
    expect(bars(body)).toEqual([['6', '11.1%']]);
  });
  it('keeps every member of a week where all share first place on the gold step', () => {
    const body = draw(week(...Array.from({ length: 10 }, () => 1)));
    expect(body.querySelectorAll('[data-step="1"] li[data-place="1"]')).toHaveLength(10);
    expect(body.querySelectorAll('[data-step]')).toHaveLength(1);
    expect(body.querySelector('[data-bars]')).toBeNull();
  });
  it('draws a step of seven or more smaller on a wide screen when anything shares the board with it', () => {
    const crowded = (...counts: number[]) => [...draw(week(...counts)).querySelectorAll('[data-crowded]')].map((step) => step.getAttribute('data-medal'));
    expect(crowded(3, 3, 2, 2, 2, 2, 2, 2, 2, 2)).toEqual(['bronze']);
    expect(crowded(3, 2, 2, 2, 2, 2, 2, 2, 2, 2)).toEqual(['silver']);
    expect(crowded(3, 3, 3, 3, 3, 3, 3, 2)).toEqual(['gold']);
    expect(crowded(9, 7, 3, 3, 3, 3, 3, 3)).toEqual([]);
    // One step holding the whole board has the full width to itself.
    expect(crowded(...Array.from({ length: 10 }, () => 1))).toEqual([]);

    const body = draw(week(3, 3, 2, 2, 2, 2, 2, 2, 2, 2));
    for (const member of body.querySelectorAll('[data-step="3"] li')) {
      expect(member.querySelector('[data-avatar]')!.className).toContain('lg:size-20');
      expect(member.className).toContain('lg:basis-36');
      expect(member.innerHTML).toContain('lg:text-2xl');
    }
    expect(body.querySelectorAll('[data-step="3"] li')).toHaveLength(8);
    // The other step keeps its size, and every size below a wide screen is unchanged.
    for (const member of body.querySelectorAll('[data-step="1"] li')) {
      expect(member.outerHTML).not.toMatch(/lg:(size|text|basis)-/);
      expect(member.querySelector('[data-avatar]')!.className).toContain('sm:size-36');
    }
  });
  it('gives a board with a long first name more width on a TV, and a step of three or more such names smaller text', () => {
    /** The week of `counts` with the member at `index` given a long (twelve-letter) first name. */
    const renamed = (index: number, ...counts: number[]) => {
      const board = week(...counts);
      return draw({ ...board, entries: board.entries.map((entry, at) => at === index ? { ...entry, firstName: 'Konstantinos' } : entry) });
    };
    const smaller = (body: Element, step: number) => [...body.querySelectorAll(`[data-step="${step}"] li`)]
      .map((member) => member.innerHTML.includes('lg:text-2xl'));

    // Plain names of eleven letters or fewer keep the board as it is.
    const board = week(9, 8, 8, 8, 8, 8, 4);
    const body = draw({ ...board, entries: board.entries.map((entry) => ({ ...entry, firstName: 'Christopher' })) });
    expect(body.querySelector('[data-wide]')).toBeNull();
    expect(body.innerHTML).not.toContain('2xl:-mx-');
    expect(smaller(body, 2)).toEqual([false, false, false, false, false]);

    // A long name anywhere widens the chart; on a step of one or two it keeps its size.
    let long = renamed(6, 9, 8, 8, 8, 8, 8, 4);
    expect(long.querySelector('[data-chart]')!.className).toContain('2xl:-mx-52');
    expect(smaller(long, 2)).toEqual([false, false, false, false, false]);
    long = renamed(0, 9, 9, 4);
    expect(smaller(long, 1)).toEqual([false, false]);

    // Three or more on the step holding it: every name there is smaller, avatars and counts are not, nor other steps.
    long = renamed(3, 9, 8, 8, 8, 4);
    expect(smaller(long, 2)).toEqual([true, true, true]);
    expect(smaller(long, 1)).toEqual([false]);
    expect(long.querySelector('[data-step="2"]')!.innerHTML).not.toMatch(/lg:(size|basis|text-lg)/);
    expect(long.querySelector('[data-crowded]')).toBeNull();
  });
  it('counts a wide name as long sooner than a narrow one, and never a name of eight characters or fewer', () => {
    // Mixed names of nine to eleven letters with wide ones among them, and all-capital names of eleven.
    for (const name of ['Maximiliano', 'Mwamwemban', 'McWilliams', 'ABCDEFGHIJK', 'KONSTANTIN', 'MWAMBAWAMBA', 'Wilhelmina']) {
      expect(isLongName(name), name).toBe(true);
    }
    for (const name of ['Christopher', 'Alexander', 'Bartholome', 'Ada', 'MWMWMWMW', 'WWWWWWWW', 'Maximili', '']) {
      expect(isLongName(name), name).toBe(false);
    }
    expect(isLongName('Konstantinos')).toBe(true);
  });
  it('weighs a first letter in lowercase, M or W like the rest, and a wide East Asian character at two', () => {
    expect(isLongName('mwamwemban')).toBe(true);
    expect(isLongName('Wwmwwmwwmw')).toBe(true);
    // A lowercase m start costs 0.4 more than a plain letter, an M start 0.7.
    expect(isLongName('maximilian')).toBe(false);
    expect(isLongName('Maximilian')).toBe(true);
    // The first letter's weight matters at the limit: ten plain letters plus an M or W start cross it, a plain one does not.
    expect(isLongName('Mbcdefghijk')).toBe(true);
    expect(isLongName('Abcdefghijk')).toBe(false);
    expect(isLongName('mbcdefghijk')).toBe(true);
    expect(isLongName('abcdefghijk')).toBe(false);
    // Eight CJK characters are 16 letters wide, so long; four are not.
    expect(isLongName('一二三四五六七八')).toBe(true);
    expect(isLongName('一二三四')).toBe(false);
  });
  it('measures each bar against the leader\'s count', () => {
    expect(bars(draw(week(4, 3, 2, 1)))).toEqual([['4', '25%']]);
    expect(bars(draw(week(20, 3, 2, 1)))).toEqual([['4', '5%']]);
    expect(bars(draw(week(7, 7, 7, 7, 7)))).toEqual([]);
  });
  it('keeps gold, silver and bronze on the podium: the bars are the theme\'s check-in colour', () => {
    const body = draw(week(8, 6, 5, 4));
    expect(body.querySelector('[data-bars] svg')!.getAttribute('class')).toContain('text-primary');
    expect(body.querySelector('[data-bars]')!.outerHTML).not.toMatch(/amber|slate|orange/);
    expect(body.innerHTML).not.toContain('style=');
  });
  it('gives every place and count as text, and hides the drawing from screen readers', () => {
    const body = draw(week(6, 6, 4, 3, 1));
    expect(body.querySelector('[data-chart]')!.getAttribute('aria-hidden')).toBe('true');
    const list = body.querySelector('[data-chart-text]')!;
    expect(list.closest('[aria-hidden]')).toBeNull();
    expect(list.getAttribute('aria-label')).toBe('Most check-ins this week');
    expect(spoken(body)).toEqual(['Place 1: Ada Z., 6 check-ins', 'Place 1: Ben Z., 6 check-ins', 'Place 3: Cal Z., 4 check-ins',
      'Place 4: Dee Z., 3 check-ins', 'Place 5: Eli Z., 1 check-in']);
  });
  it('shows a member\'s photo on the podium and below it when the board has one', () => {
    const board = week(4, 3, 2, 1);
    const body = draw({ ...board, entries: board.entries.map((entry) => ({ ...entry, photo: '/photo/' + entry.firstName })) });
    expect([...body.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual(['/photo/Ada', '/photo/Ben', '/photo/Cal', '/photo/Dee']);
  });
  it('says there are no check-ins in an empty week', () => {
    const body = draw(week());
    expect(text(body)).toContain('No check-ins yet this week');
    expect(body.querySelector('[data-empty]')).not.toBeNull();
    expect(body.querySelector('[data-podium], [data-bars], [data-place], [data-chart-text]')).toBeNull();
  });
  it('is drawn inside the leaderboard page', () => {
    const html = leaderboardPage({ gymName: 'Harbour Gym', board: week(2, 1), path: '/display/token/leaderboard', t, style: 'podium', draw: podiumBoard });
    expect(html).toMatch(/data-board="podium".*data-podium.*data-medal="gold".*Ada Z\./s);
  });
});
