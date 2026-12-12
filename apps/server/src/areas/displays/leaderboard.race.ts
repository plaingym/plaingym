// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { LeaderboardEntry } from './leaderboard.js';
import { avatar, boardText, chartText, checkinColour, checkinsText, emptyBoard, entryName, pageRow, todayIndex, weekdayName,
  type BoardInput, type BoardRenderer } from './leaderboard.page.js';

/** A member's check-ins so far at the end of each day, from Monday to today. */
export function runningTotals(days: readonly number[], today: number): number[] {
  let sum = 0;
  return days.slice(0, today + 1).map((count) => (sum += count));
}

/**
 * Where a member's bar ends: their check-ins by day up to today, added up, which is also where a replay ends it. The
 * bars and their scale use this, so a bar as served and as replayed always match.
 */
const barEnd = (days: readonly number[], today: number) => runningTotals(days, today).at(-1) ?? 0;

/** Writes a share as an SVG width, such as "33.33%". */
const share = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 2 });
/** A bar's width: its check-ins as a share of the longest bar's. */
const barWidth = (count: number, most: number) => share.format(count / most);

/** The week's days above the bars, today marked; the page's script moves the mark along while it replays the week. */
function weekStrip({ board, locale }: Pick<BoardInput, 'board' | 'locale'>) {
  const today = todayIndex(board);
  return h('ol', { class: 'm-0 flex list-none gap-1 p-0 text-sm font-semibold sm:gap-3 sm:text-2xl', 'data-race-week': '' },
    ...board.days.map((date, index) => h('li', { key: date, 'data-race-day': String(index),
      ...(index === today ? { 'data-race-current': '' } : {}),
      class: 'min-w-0 flex-1 rounded-lg border border-border py-1 text-center data-race-current:border-primary data-race-current:bg-primary data-race-current:text-primary-foreground'
        + (index > today ? ' border-dashed text-muted-foreground' : '') }, weekdayName(date, locale))));
}

/**
 * One member's lane: the place, avatar, name and check-ins, over a bar as long as their share of the leader's. The bar
 * is an SVG width, since the page's policy allows no inline style. `data-move-key` is how the page's script knows the
 * row again after a read, to slide it to a new place: the name the row shows, so it says nothing more about anyone.
 */
function lane(entry: LeaderboardEntry, index: number, most: number, { board, t }: Pick<BoardInput, 'board' | 't'>) {
  const name = entryName(t, entry);
  return h('li', { key: String(index), 'data-place': String(entry.place), 'data-move-key': name,
    'data-race-totals': runningTotals(entry.days, todayIndex(board)).join(','),
    class: 'relative flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-3 text-card-foreground sm:gap-6 sm:px-6 sm:py-4 lg:py-1 ' + pageRow },
  h('span', { class: 'w-8 shrink-0 text-2xl font-bold tabular-nums sm:w-20 sm:text-5xl lg:w-16 lg:text-4xl' }, boardText(t, 'place', { place: entry.place })),
  avatar(entry),
  h('div', { class: 'min-w-0 flex-1 space-y-2 lg:space-y-1' },
    // On a phone the count goes under the name, so a long name keeps its width.
    h('div', { class: 'flex flex-col gap-x-6 sm:flex-row sm:items-baseline sm:justify-between' },
      h('span', { class: 'min-w-0 break-words text-xl font-semibold sm:text-4xl lg:text-3xl' }, name),
      h('span', { class: 'shrink-0 text-lg tabular-nums sm:text-3xl lg:text-2xl' }, checkinsText(t, entry.count))),
    h('svg', { class: 'block h-3 w-full rounded-full bg-muted sm:h-6 lg:h-4 ' + checkinColour.text },
      h('rect', { 'data-race-bar': '', width: barWidth(barEnd(entry.days, todayIndex(board)), most), height: '100%', rx: '6', fill: 'currentColor' }))));
}

/**
 * The Race board: a bar for each place, all on the leader's scale, under the week's days. It is drawn as the week stands
 * now; the page's script (`refresh.browser.ts`) replays the bars growing from Monday to today and slides rows that
 * change places. Screen readers get each place's check-ins, in total and by day, as text instead of the chart.
 */
export const raceBoard: BoardRenderer = ({ board, t, locale }) => {
  if (board.entries.length === 0) return emptyBoard(t);
  const days = board.days.slice(0, todayIndex(board) + 1);
  const most = Math.max(...board.entries.map((entry) => barEnd(entry.days, todayIndex(board))), 1);
  const dayList = new Intl.ListFormat(locale, { style: 'short', type: 'unit' });
  return h('div', null,
    h('div', { class: 'flex flex-col gap-3 sm:gap-5 lg:gap-2', 'aria-hidden': 'true', 'data-race': '', 'data-race-days': String(days.length), 'data-race-most': String(most) },
      weekStrip({ board, locale }),
      h('ol', { class: 'm-0 list-none space-y-3 p-0 lg:space-y-1', 'data-page-rows': '' },
        ...board.entries.map((entry, index) => lane(entry, index, most, { board, t })))),
    chartText(boardText(t, 'entries'), board.entries.map((entry) => boardText(t, 'raceText', {
      place: entry.place, name: entryName(t, entry), checkins: checkinsText(t, entry.count),
      days: dayList.format(days.map((date, index) => boardText(t, 'raceDay', { day: weekdayName(date, locale, 'long'),
        checkins: checkinsText(t, entry.days[index] ?? 0) }))),
    }))));
};
