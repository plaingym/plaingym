// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import { displayLayout } from './hub.page.js';
import type { Leaderboard } from './leaderboard.js';
import { displayRefreshScriptPath } from './refresh.browser.js';

/** The page reads its board again this often, by script (`refresh.browser.ts`), without reloading the document. */
export const leaderboardRefreshSeconds = 60;
const tool = 'inline-flex min-h-11 items-center justify-center rounded-lg border border-border bg-background px-4 py-2 text-base font-semibold text-foreground hover:bg-muted outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring';

const text = (t: Translator, key: string, values?: Record<string, string | number>) => t('displays/leaderboard:' + key, values);
/** A gym-local calendar date as words, such as "Monday, November 30". */
function dayLabel(date: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(date + 'T00:00:00Z'));
}

/**
 * The weekly leaderboard under the display link: the week's dates, then each place with the member's first name, last
 * initial and check-in count, or an empty state. Its script reads the page at `path` again every minute and swaps in
 * the board (`data-refresh-region`), with a Pause updates / Resume updates button; there is no timed reload.
 */
export function leaderboardPage(input: { gymName: string; board: Leaderboard; path: string; t: Translator; locale?: string }) {
  const { t, board } = input, locale = input.locale ?? 'en';
  const week = h('p', { class: 'text-lg text-muted-foreground sm:text-2xl', 'data-week': board.weekStart },
    text(t, 'week', { start: dayLabel(board.weekStart, locale), end: dayLabel(board.weekEnd, locale) }));
  const list = board.entries.length === 0
    ? h('section', { class: 'space-y-2 rounded-xl border border-border bg-card p-6 sm:p-10' },
      h('h2', { class: 'text-2xl font-semibold sm:text-4xl' }, text(t, 'empty')),
      h('p', { class: 'text-lg sm:text-2xl' }, text(t, 'emptyHelp')))
    : h('ol', { class: 'm-0 list-none space-y-3 p-0', 'aria-label': text(t, 'entries') },
      ...board.entries.map((entry, index) => h('li', { key: String(index), 'data-place': String(entry.place),
        class: 'flex min-w-0 items-center gap-4 rounded-xl border border-border bg-card px-4 py-3 text-card-foreground sm:gap-8 sm:px-8 sm:py-5' },
      h('span', { class: 'w-12 shrink-0 text-2xl font-bold tabular-nums sm:w-20 sm:text-5xl', 'aria-label': text(t, 'placeLabel', { place: entry.place }) },
        text(t, 'place', { place: entry.place })),
      h('span', { class: 'min-w-0 flex-1 break-words text-2xl font-semibold sm:text-5xl' },
        text(t, 'name', { firstName: entry.firstName, lastInitial: entry.lastInitial })),
      h('span', { class: 'shrink-0 text-right text-lg tabular-nums sm:text-3xl' },
        entry.count === 1 ? text(t, 'checkinsOne') : text(t, 'checkinsOther', { count: entry.count })))));
  const message = (name: string, key: string) => h('span', { 'data-message': name }, t('displays/link:' + key));
  return displayLayout({ gymName: input.gymName, title: text(t, 'title'), t, locale,
    content: h('div', { class: 'space-y-6', 'data-display-refresh': '', 'data-refresh-url': input.path,
      'data-refresh-seconds': String(leaderboardRefreshSeconds) },
    h('p', { 'data-refresh-note': '', role: 'status', hidden: true,
      class: 'rounded-xl border border-border bg-card px-4 py-3 text-lg text-card-foreground sm:text-2xl' }),
    h('div', { class: 'space-y-6', 'data-refresh-region': '' }, week, list),
    h('div', { class: 'flex flex-wrap gap-3' },
      h('button', { type: 'button', 'data-refresh-toggle': '', hidden: true, class: tool }, t('displays/link:pauseUpdates'))),
    h('noscript', null, h('p', { class: 'text-base text-muted-foreground' }, text(t, 'noScript'))),
    h('div', { hidden: true, 'data-messages': '' },
      message('pause', 'pauseUpdates'), message('resume', 'resumeUpdates'), message('gone', 'pageGone'))),
    head: [h('script', { src: displayRefreshScriptPath, defer: true })] });
}
