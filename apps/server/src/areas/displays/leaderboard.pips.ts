// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { LeaderboardEntry } from './leaderboard.js';
import { avatar, boardText, chartText, checkinColour, checkinsText, emptyBoard, entryName, pagedColumns, pageRow, stackable, stackedRow, todayIndex,
  type BoardRenderer } from './leaderboard.page.js';

/** The places' rows on a wide screen, filled down one column and then the next: half of up to ten places, rounded up. */
const placeRows = [
  'lg:grid-rows-[auto]',
  'lg:grid-rows-[auto_auto]',
  'lg:grid-rows-[auto_auto_auto]',
  'lg:grid-rows-[auto_auto_auto_auto]',
  'lg:grid-rows-[auto_auto_auto_auto_auto]',
] as const;

/**
 * One check-in. Today's carry a ring in the same colour, an outline. Forced colours replace background colours with
 * the page's, so there the dot is filled with the text's system colour.
 */
const pip = (today: boolean, key?: number) => h('span', { ...(key === undefined ? {} : { key: String(key) }), 'data-pip': today ? 'today' : '',
  class: 'inline-block size-4 shrink-0 rounded-full forced-colors:bg-[CanvasText] sm:size-7 lg:size-6 ' + checkinColour.fill
    + (today ? ' outline-2 outline-offset-2 outline-primary sm:outline-4 lg:outline-2' : '') });

/** A member's check-ins on today's date. */
const todays = (entry: LeaderboardEntry, today: number) => entry.days[today] ?? 0;

/** A dot for each of the week's check-ins, Monday's first. */
const dots = (entry: LeaderboardEntry, today: number) => entry.days.flatMap((count, day) => Array.from({ length: count }, () => day === today))
  .map((isToday, index) => pip(isToday, index));

/**
 * The Pips board: each place with a dot for every check-in this week, today's ringed. A wide screen sets the places in
 * two columns, so a TV shows all ten. Screen readers get each place's check-ins, and today's among them, as text instead.
 */
export const pipsBoard: BoardRenderer = ({ board, t }) => {
  if (board.entries.length === 0) return emptyBoard(t);
  const today = todayIndex(board);
  return h('div', null,
    h('div', { class: 'space-y-3 lg:space-y-2', 'aria-hidden': 'true', 'data-chart': '' },
      h('p', { class: 'flex items-center gap-4 pl-2 text-base text-muted-foreground sm:text-2xl', 'data-pips-key': '' },
        pip(true), boardText(t, 'pipsKey')),
      h('ol', { class: `m-0 grid list-none grid-cols-1 gap-3 p-0 lg:grid-flow-col lg:grid-cols-2 lg:gap-2 ${pagedColumns} `
        + placeRows[Math.ceil(board.entries.length / 2) - 1], 'data-page-rows': '', [stackable]: '' },
        ...board.entries.map((entry, index) => h('li', { key: String(index), 'data-place': String(entry.place),
          class: 'flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-3 text-card-foreground sm:gap-6 sm:px-6 sm:py-4 lg:gap-3 lg:px-3 lg:py-2 ' + pageRow + ' ' + stackedRow },
        h('span', { class: 'w-9 shrink-0 text-xl font-bold tabular-nums sm:w-16 sm:text-4xl lg:w-12 lg:text-3xl' }, boardText(t, 'place', { place: entry.place })),
        avatar(entry),
        // Name, count and dots stack; a wide screen sets the count beside the name, over the dots.
        h('span', { class: 'flex min-w-0 flex-1 flex-col gap-1 lg:flex-row lg:flex-wrap lg:items-baseline lg:justify-between lg:gap-x-3' },
          h('span', { class: 'min-w-0 break-words text-xl font-semibold sm:text-4xl lg:text-2xl' }, entryName(t, entry)),
          h('span', { class: 'text-base tabular-nums sm:text-2xl' }, checkinsText(t, entry.count)),
          h('span', { class: 'flex min-w-0 flex-wrap gap-3 p-1.5 sm:gap-4 lg:basis-full lg:gap-2', 'data-pips': '' }, ...dots(entry, today))))))),
    chartText(boardText(t, 'entries'), board.entries.map((entry) => boardText(t, 'pipsText',
      { place: entry.place, name: entryName(t, entry), checkins: checkinsText(t, entry.count), today: todays(entry, today) }))));
};
