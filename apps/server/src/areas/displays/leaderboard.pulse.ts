// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import { formatCount, type Translator } from '@plaingym/shared';
import { boardText, chartText, checkinColour, checkinsText, todayIndex, weekdayName, type BoardRenderer } from './leaderboard.page.js';

/** Today's column is drawn paler inside a dashed edge, since the day isn't over. */
const partial = 'fill-primary/40 stroke-primary';
const swatch = 'inline-block shrink-0';

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** The chart's full height: SVG lengths are percentages of it. */
const full = 100;
/** The tallest value's share of the chart's height that `value` takes; any check-in at all stays visible. */
const height = (value: number, tallest: number) => value === 0 ? 0 : Math.max(1.5, value * full / tallest);

/** This week so far against last week up to the same weekday and time, in words. */
function comparison(t: Translator, difference: number) {
  if (difference === 0) return boardText(t, 'pulse.level');
  return boardText(t, difference > 0 ? 'pulse.more' : 'pulse.fewer', { count: Math.abs(difference) });
}

/** A headline number under its label. */
function figure(name: string, label: string, value: string) {
  return h('p', { class: 'flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-card px-4 py-3 text-card-foreground sm:px-8 sm:py-5 lg:in-data-short-screen:gap-0 lg:in-data-short-screen:py-2',
    [name]: '' },
  h('span', { class: 'text-lg text-muted-foreground sm:text-2xl' }, label),
  h('span', { class: 'break-words text-3xl font-bold tabular-nums sm:text-6xl lg:in-data-short-screen:text-5xl' }, value));
}

/**
 * The Gym pulse board, which names no one: it draws only the gym's totals. This week so far and last week up to the
 * same point head it; below them a column for each day from Monday to Sunday, today's marked as partial, with a marker
 * at last week's count for the same day. A gym with no check-ins last week gets no comparison and no markers. The
 * columns are SVG (the page's policy allows no inline styles); screen readers get each day's numbers as text.
 */
export const pulseBoard: BoardRenderer = ({ board, t, locale }) => {
  const { thisWeek, lastWeek, lastWeekToDate } = board.totals, today = todayIndex(board);
  const soFar = sum(thisWeek), compared = sum(lastWeek) > 0, tallest = Math.max(1, ...thisWeek, ...lastWeek);
  const summary = h('div', { class: 'space-y-3 lg:in-data-short-screen:space-y-2', 'data-summary': '' },
    h('div', { class: 'grid gap-3 lg:grid-cols-2' },
      figure('data-this-week', boardText(t, 'pulse.thisWeek'), checkinsText(t, soFar)),
      compared ? figure('data-last-week-to-date', boardText(t, 'pulse.lastWeekPoint'), checkinsText(t, lastWeekToDate)) : null),
    h('p', { class: 'text-xl font-semibold sm:text-3xl', 'data-comparison': '' },
      compared ? comparison(t, soFar - lastWeekToDate) : boardText(t, 'pulse.noLastWeek')));

  const column = (date: string, day: number) => {
    const toCome = day > today, now = day === today, bar = height(thisWeek[day]!, tallest), marker = full - height(lastWeek[day]!, tallest);
    return h('li', { key: date, class: 'flex min-w-0 flex-col items-center gap-2 text-center', 'data-day': date,
      ...(toCome ? { 'data-to-come': '' } : { 'data-count': String(thisWeek[day]) }), ...(now ? { 'data-today': '' } : {}),
      ...(compared ? { 'data-last-week': String(lastWeek[day]) } : {}) },
    // A day still to come has no number yet; the space keeps the columns level.
    h('span', { class: 'text-sm font-bold tabular-nums sm:text-3xl', 'data-number': '' }, toCome ? ' ' : formatCount(thisWeek[day]!, locale)),
    h('svg', { class: 'h-40 w-full overflow-visible border-b-2 border-border sm:h-80 lg:in-data-short-screen:h-36', focusable: 'false' },
      toCome || bar === 0 ? null : h('rect', { x: '10%', width: '80%', y: (full - bar) + '%', height: bar + '%', 'data-bar': '',
        ...(now ? { class: partial, 'stroke-width': '3', 'stroke-dasharray': '6 4' } : { class: 'fill-primary' }) }),
      compared ? h('line', { x1: '0', x2: '100%', y1: marker + '%', y2: marker + '%', class: 'stroke-foreground', 'stroke-width': '4',
        'data-marker': '' }) : null),
    h('span', { class: 'flex min-w-0 flex-col text-sm sm:text-xl lg:text-2xl ' + (now ? 'font-bold' : 'text-muted-foreground') },
      h('span', null, weekdayName(date, locale)),
      now ? h('span', { class: 'text-xs sm:text-lg lg:text-2xl ' + checkinColour.text }, boardText(t, 'pulse.soFar')) : null));
  };
  const key = (name: string, look: string) => h('li', { key: name, class: 'flex items-center gap-2' },
    h('span', { class: swatch + ' ' + look }), boardText(t, 'pulse.' + name));
  const legend = h('ul', { class: 'm-0 flex list-none flex-wrap gap-x-6 gap-y-2 p-0 text-base sm:text-2xl', 'data-legend': '' },
    key('legendThisWeek', 'size-5 sm:size-7 ' + checkinColour.fill),
    key('legendToday', 'size-5 border-2 border-dashed bg-primary/40 sm:size-7 ' + checkinColour.border),
    compared ? key('legendLastWeek', 'h-1 w-6 bg-foreground sm:w-10') : null);

  const dayText = (date: string, day: number) => {
    const values = { day: weekdayName(date, locale, 'long'), lastWeek: checkinsText(t, lastWeek[day]!) };
    if (day > today) return boardText(t, 'pulse.dayToCome', values);
    return boardText(t, day === today ? 'pulse.today' : 'pulse.day', { ...values, checkins: checkinsText(t, thisWeek[day]!) });
  };
  return h('div', { class: 'space-y-4 lg:in-data-short-screen:space-y-2' }, summary,
    h('div', { 'aria-hidden': 'true', class: 'space-y-4 rounded-xl border border-border bg-card px-3 py-4 text-card-foreground sm:px-6 sm:py-6 lg:in-data-short-screen:space-y-2 lg:in-data-short-screen:py-3' },
      h('ol', { class: 'm-0 grid list-none grid-cols-7 gap-1 p-0 sm:gap-4' }, ...board.days.map(column)),
      legend),
    chartText(boardText(t, 'pulse.chart'), board.days.map(dayText)));
};
