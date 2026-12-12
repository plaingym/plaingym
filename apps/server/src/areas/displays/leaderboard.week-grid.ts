// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { LeaderboardEntry } from './leaderboard.js';
import { avatar, boardText, chartText, checkinColour, checkinsText, emptyBoard, entryName, pageRow, todayIndex, weekdayName,
  type BoardRenderer } from './leaderboard.page.js';

/** A day's shade by its check-ins: none, one, two, and three or more, each a step further into the check-in colour. */
const shades = ['bg-border/25', 'bg-primary/50', 'bg-primary/75', checkinColour.fill] as const;
/** A day still to come is only an outline. */
const outline = 'border-2 border-dashed border-border';
/** The seven day columns, the same for the weekday names and every member's cells, so they line up. */
const columns = 'grid w-full grid-cols-7 gap-1 sm:gap-2 lg:w-112 lg:shrink-0';
const cell = 'h-8 rounded-md sm:h-12';
const swatch = 'inline-block size-5 shrink-0 rounded sm:size-7 lg:size-6';

/** The shade a day with this many check-ins gets, from 0 (none) to 3 (three or more). */
export const shadeLevel = (count: number) => Math.min(count, shades.length - 1);

/** What each shade and the outline stand for. */
function legend(t: Translator) {
  const key = (name: string, look: string, text: string) => h('li', { key: name, class: 'flex items-center gap-2' },
    h('span', { class: swatch + ' ' + look }), text);
  return h('div', { class: 'flex flex-wrap items-center gap-x-5 gap-y-2 text-base sm:text-2xl', 'data-legend': '' },
    h('span', { class: 'font-semibold' }, boardText(t, 'weekGrid.legend')),
    h('ul', { class: 'm-0 flex list-none flex-wrap gap-x-5 gap-y-2 p-0' },
      ...shades.map((shade, level) => key('level-' + level, shade,
        level === shades.length - 1 ? boardText(t, 'weekGrid.orMore', { count: level }) : String(level))),
      key('to-come', outline, boardText(t, 'weekGrid.toCome'))));
}

/**
 * The Week grid board: each place with the member's avatar, name and week's check-ins, and a cell for each day from
 * Monday to Sunday, shaded by that day's check-ins; days still to come are outlined. The cells go under the name on a
 * phone and tablet and beside it on a wider screen. Screen readers get each place's counts day by day as text.
 */
export const weekGridBoard: BoardRenderer = ({ board, t, locale }) => {
  if (board.entries.length === 0) return emptyBoard(t);
  const today = todayIndex(board);
  const header = h('div', { class: 'flex justify-end border-x border-transparent px-3 sm:px-6' },
    h('div', { class: columns, 'data-weekdays': '' }, ...board.days.map((date, index) => h('span', { key: date,
      class: 'min-w-0 truncate border-b-4 text-center text-sm sm:text-xl lg:text-2xl '
        + (index === today ? checkinColour.border + ' font-bold' : 'border-transparent text-muted-foreground'),
      ...(index === today ? { 'data-today': '' } : {}) }, weekdayName(date, locale)))));
  const row = (entry: LeaderboardEntry, index: number) => h('li', { key: String(index), 'data-place': String(entry.place),
    class: 'flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card px-3 py-3 text-card-foreground sm:px-6 lg:flex-row lg:items-center lg:gap-6 lg:py-0.5 ' + pageRow },
  h('div', { class: 'flex min-w-0 items-center gap-3 lg:flex-1 lg:gap-4' },
    h('span', { class: 'w-9 shrink-0 text-2xl font-bold tabular-nums sm:w-16 sm:text-4xl lg:w-14 lg:text-3xl' }, boardText(t, 'place', { place: entry.place })),
    avatar(entry),
    // The count goes under the name; a wide screen sets it beside the name, where there is room.
    h('span', { class: 'flex min-w-0 flex-1 flex-col lg:flex-row lg:flex-wrap lg:items-baseline lg:gap-x-4' },
      h('span', { class: 'min-w-0 break-words text-xl font-semibold sm:text-4xl lg:text-3xl' }, entryName(t, entry)),
      h('span', { class: 'text-base tabular-nums sm:text-2xl' }, checkinsText(t, entry.count)))),
  h('div', { class: columns }, ...board.days.map((date, day) => day > today
    ? h('span', { key: date, class: cell + ' ' + outline, 'data-day': date, 'data-to-come': '' })
    : h('span', { key: date, class: cell + ' ' + shades[shadeLevel(entry.days[day]!)], 'data-day': date,
      'data-count': String(entry.days[day]) }))));
  const list = new Intl.ListFormat(locale, { style: 'long', type: 'unit' });
  const dayText = (entry: LeaderboardEntry, date: string, day: number) => {
    const values = { day: weekdayName(date, locale, 'long') };
    if (day > today) return boardText(t, 'weekGrid.dayToCome', values);
    return boardText(t, day === today ? 'weekGrid.today' : 'weekGrid.day', { ...values, checkins: checkinsText(t, entry.days[day]!) });
  };
  return h('div', null,
    h('div', { 'aria-hidden': 'true', class: 'space-y-3 lg:space-y-2' }, legend(t), header,
      h('ol', { class: 'm-0 list-none space-y-3 p-0 lg:space-y-1', 'data-page-rows': '' }, ...board.entries.map(row))),
    chartText(boardText(t, 'entries'), board.entries.map((entry) => boardText(t, 'weekGrid.text', {
      place: entry.place, name: entryName(t, entry), checkins: checkinsText(t, entry.count),
      days: list.format(board.days.map((date, day) => dayText(entry, date, day))),
    }))));
};
