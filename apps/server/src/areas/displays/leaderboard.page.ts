// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { BrandScheme } from '@plaingym/shared/brand';
import { leaderboardStyles, type LeaderboardStyle } from '@plaingym/shared/contracts';
import { currentFormattingLocale } from '../../core/context-locale.js';
import { displayLayout } from './hub.page.js';
import type { Leaderboard, LeaderboardEntry } from './leaderboard.js';
import { displayRefreshScriptPath } from './refresh.browser.js';

type Node = ReturnType<typeof h>;

/** The page reads its board again this often, by script (`refresh.browser.ts`), without reloading the document. */
export const leaderboardRefreshSeconds = 60;
const tool = 'inline-flex min-h-11 items-center justify-center rounded-lg border border-border bg-background px-4 py-2 text-lg font-semibold text-foreground hover:bg-muted outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring';
/** The pause button reads across the room on a wall screen; the style switcher's links stay compact. */
const pause = tool + ' lg:text-2xl lg:leading-tight';

/** What every board style draws from: the week's board, and the page's translator and locale. */
export interface BoardInput {
  readonly board: Leaderboard;
  readonly t: Translator;
  readonly locale: string;
}
/**
 * One board style. It draws the board below the page's dates, inside the region the page's script swaps on every
 * read, readable across a room on a TV and at 360 px on a phone without sideways scrolling.
 */
export type BoardRenderer = (input: BoardInput) => Node;

/** A message from the leaderboard's locale file. */
export const boardText = (t: Translator, key: string, values?: Record<string, string | number>) => t('displays/leaderboard:' + key, values);
/** A member as the board names them: first name and last initial. */
export const entryName = (t: Translator, entry: Pick<LeaderboardEntry, 'firstName' | 'lastInitial'>) =>
  boardText(t, 'name', { firstName: entry.firstName, lastInitial: entry.lastInitial });
/** "1 check-in", "3 check-ins". */
export const checkinsText = (t: Translator, count: number) => boardText(t, 'checkins', { count });
/** A gym-local calendar date as words, such as "Monday, November 30". */
export function dayLabel(date: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(date + 'T00:00:00Z'));
}
/** A gym-local calendar date's weekday, such as "Mon" (`short`) or "Monday" (`long`). */
export function weekdayName(date: string, locale: string, width: 'short' | 'long' = 'short') {
  return new Intl.DateTimeFormat(locale, { weekday: width, timeZone: 'UTC' }).format(new Date(date + 'T00:00:00Z'));
}
/** Today's place in the board's week, 0 for Monday to 6 for Sunday. */
export const todayIndex = (board: Pick<Leaderboard, 'days' | 'today'>) => board.days.indexOf(board.today);

/**
 * The one theme colour every style draws check-ins in, the theme's own primary colour in light and dark: `fill` for
 * bars, dots and cells, `onFill` for text on them, `text` and `border` for marks and outlines. Gold, silver and bronze
 * are the podium's alone.
 */
export const checkinColour = { fill: 'bg-primary', onFill: 'text-primary-foreground', text: 'text-primary', border: 'border-primary' } as const;

/**
 * A board's rows fill a wall screen a page at a time when they don't all fit it: the list marked `data-page-rows` holds
 * rows with `pageRow`, which the page's script marks `data-paged-out` while another page shows (`refresh.browser.ts`).
 * A paged-out row leaves the screen but not a screen reader.
 */
export const pageRow = 'data-paged-out:sr-only';
/**
 * A two-column list of rows drops its fixed rows while paged (`data-paged`), so a page's rows stay together. While
 * `data-stacked` it sets two columns that each stack on their own row heights, still reading down; its rows take
 * `stackedRow`.
 */
export const pagedColumns = 'lg:data-paged:grid-flow-row lg:data-paged:grid-rows-none lg:data-stacked:block lg:data-stacked:columns-2 '
  + 'lg:data-stacked:gap-x-2';
/**
 * Keeps a stacked column's rows whole and apart. The classes sit on the row: the public stylesheet's scan reads no `*`,
 * so a class the list sets on its children is never compiled.
 */
export const stackedRow = 'lg:in-data-stacked:mb-2 lg:in-data-stacked:break-inside-avoid';
/** Marks a `pagedColumns` list, the only kind the page's script tries to stack. */
export const stackable = 'data-stackable';

// A row's avatar is a little smaller from `lg`, so ten rows fit a TV; so is one on a crowded podium step (`crowded`).
// A screen shorter than a TV (`data-short-screen`) draws the podium's large ones smaller.
const avatarSizes = {
  small: 'size-10 text-base sm:size-16 sm:text-2xl lg:size-14 lg:text-xl',
  large: 'size-20 text-3xl sm:size-36 sm:text-6xl lg:in-data-short-screen:size-24 lg:in-data-short-screen:text-4xl',
  crowded: 'size-20 text-3xl sm:size-36 sm:text-6xl lg:size-20 lg:text-3xl',
} as const;
/**
 * A member's avatar: their initials, with their photo over them when the board has one for them. A photo that can't be
 * read is hidden by the page's script (`refresh.browser.ts`, by `data-avatar-photo`), which shows the initials.
 * Screen readers skip it, since the name beside it says who it is.
 */
export function avatar(entry: Pick<LeaderboardEntry, 'initials' | 'photo'>, size: keyof typeof avatarSizes = 'small'): Node {
  return h('span', { 'aria-hidden': 'true', 'data-avatar': '',
    class: 'relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full border-2 border-border bg-secondary font-bold leading-none text-secondary-foreground ' + avatarSizes[size] },
  entry.initials,
  // The photo's own background keeps the initials from showing through a transparent one.
  entry.photo ? h('img', { src: entry.photo, alt: '', class: 'absolute inset-0 size-full bg-secondary object-cover', 'data-avatar-photo': '' }) : null);
}

/**
 * A chart's numbers as text for screen readers: a visually hidden list named `label`. The chart it describes is
 * hidden from them (`aria-hidden`), so they hear each number once.
 */
export function chartText(label: string, lines: readonly string[]): Node {
  return h('ul', { class: 'sr-only', 'aria-label': label, 'data-chart-text': '' }, ...lines.map((line, index) => h('li', { key: String(index) }, line)));
}
/** The text version of a board that names members: each place with its name and check-ins. */
export function placesText(t: Translator, board: Pick<Leaderboard, 'entries'>): Node {
  return chartText(boardText(t, 'entries'), board.entries.map((entry) =>
    boardText(t, 'placeText', { place: entry.place, name: entryName(t, entry), checkins: checkinsText(t, entry.count) })));
}

/** The board before anyone has checked in this week. */
export function emptyBoard(t: Translator): Node {
  return h('section', { class: 'space-y-2 rounded-xl border border-border bg-card p-6 sm:p-10', 'data-empty': '' },
    h('h2', { class: 'text-2xl font-semibold sm:text-4xl' }, boardText(t, 'empty')),
    h('p', { class: 'text-xl sm:text-2xl' }, boardText(t, 'emptyHelp')));
}

/** The List board: each place with the member's avatar, first name, last initial and check-ins. */
export const listBoard: BoardRenderer = ({ board, t }) => board.entries.length === 0 ? emptyBoard(t)
  : h('ol', { class: 'm-0 list-none space-y-3 p-0 lg:space-y-1.5', 'aria-label': boardText(t, 'entries'), 'data-page-rows': '' },
    ...board.entries.map((entry, index) => h('li', { key: String(index), 'data-place': String(entry.place),
      class: 'flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-card-foreground sm:gap-8 sm:px-8 sm:py-5 lg:py-1.5 ' + pageRow },
    h('span', { class: 'w-10 shrink-0 text-2xl font-bold tabular-nums sm:w-20 sm:text-5xl lg:text-4xl', 'aria-label': boardText(t, 'placeLabel', { place: entry.place }) },
      boardText(t, 'place', { place: entry.place })),
    avatar(entry),
    // On a phone the count goes under the name, so a long name keeps its width.
    h('span', { class: 'flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:gap-8' },
      h('span', { class: 'min-w-0 break-words text-2xl font-semibold sm:flex-1 sm:text-5xl lg:text-4xl' }, entryName(t, entry)),
      h('span', { class: 'shrink-0 text-lg tabular-nums sm:text-right sm:text-3xl' }, checkinsText(t, entry.count))))));

/** The page's address showing `style` for this visitor only: the demo's style switcher. */
export const styledPath = (path: string, style: LeaderboardStyle) => `${path}?style=${style}`;

/**
 * The demo's style switcher: a link per board style to the same page in that style, the one shown marked. Each is at
 * least 44 px tall and the row wraps on a phone; from `lg` the help text sits beside the buttons, which leaves the
 * board more of a TV's height. Nothing is saved: the style rides on the page's own address.
 */
function styleSwitcher(t: Translator, path: string, current: LeaderboardStyle): Node {
  return h('nav', { class: 'space-y-2 lg:flex lg:items-center lg:gap-4 lg:space-y-0', 'aria-label': boardText(t, 'switcher'), 'data-style-switcher': '' },
    h('p', { class: 'text-lg text-muted-foreground sm:text-xl lg:min-w-0 lg:flex-1 lg:leading-snug' }, boardText(t, 'switcherHelp')),
    h('ul', { class: 'm-0 flex list-none flex-wrap gap-2 p-0 sm:gap-3 lg:shrink-0 lg:gap-2' }, ...leaderboardStyles.map((style) => h('li', { key: style },
      h('a', { href: styledPath(path, style), 'data-style': style, ...(style === current ? { 'aria-current': 'page' } : {}),
        class: tool + (style === current ? ' border-primary bg-primary text-primary-foreground hover:bg-primary' : '') },
      boardText(t, 'style.' + style))))));
}

/**
 * The weekly leaderboard under the display link: the week's dates, then the board in `style` (`draw`), each style's
 * own drawing of the same week. Its script reads the page at `path` again every minute and swaps in the dates and
 * board (`data-refresh-region`), with a Pause updates / Resume updates button; there is no timed reload. With
 * `switcher` (demo mode only), a row of links above the board shows the page in each style; a style chosen there
 * is in `path`, so the refresh keeps it.
 */
export function leaderboardPage(input: { gymName: string; scheme?: BrandScheme | undefined; board: Leaderboard; path: string; t: Translator;
  style: LeaderboardStyle; draw: BoardRenderer; switcher?: { path: string } }) {
  const { t, board } = input, locale = currentFormattingLocale();
  const week = h('p', { class: 'text-lg text-muted-foreground sm:text-2xl', 'data-week': board.weekStart },
    boardText(t, 'week', { start: dayLabel(board.weekStart, locale), end: dayLabel(board.weekEnd, locale) }));
  const message = (name: string, key: string) => h('span', { 'data-message': name }, t('displays/link:' + key));
  return displayLayout({ gymName: input.gymName, scheme: input.scheme, title: boardText(t, 'title'), t,
    content: h('div', { class: 'space-y-6 lg:space-y-3', 'data-display-refresh': '', 'data-refresh-url': input.path,
      'data-refresh-seconds': String(leaderboardRefreshSeconds) },
    h('p', { 'data-refresh-note': '', role: 'status', hidden: true,
      class: 'rounded-xl border border-border bg-card px-4 py-3 text-lg text-card-foreground sm:text-2xl' }),
    input.switcher ? styleSwitcher(t, input.switcher.path, input.style) : null,
    h('div', { class: 'space-y-6 lg:space-y-3', 'data-refresh-region': '' }, week,
      h('div', { class: 'min-w-0', 'data-board': input.style }, input.draw({ board, t, locale }))),
    h('div', { class: 'flex flex-wrap items-center gap-3' },
      h('button', { type: 'button', 'data-refresh-toggle': '', hidden: true, class: pause }, t('displays/link:pauseUpdates')),
      // Which page of a board shows, when its rows don't fit the screen.
      h('p', { 'data-page-note': '', 'aria-hidden': 'true', hidden: true, class: 'm-0 text-2xl font-semibold tabular-nums' })),
    h('noscript', null, h('p', { class: 'text-xl text-muted-foreground' }, boardText(t, 'noScript'))),
    h('div', { hidden: true, 'data-messages': '' },
      message('pause', 'pauseUpdates'), message('resume', 'resumeUpdates'), message('gone', 'pageGone'))),
    head: [h('script', { src: displayRefreshScriptPath, defer: true })] });
}
