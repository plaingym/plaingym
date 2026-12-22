// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { LeaderboardEntry } from './leaderboard.js';
import { avatar, boardText, checkinColour, checkinsText, emptyBoard, entryName, pagedColumns, pageRow, placesText, stackable, stackedRow, type BoardRenderer }
  from './leaderboard.page.js';

/** The three steps by place. Gold, silver and bronze are the only colours besides the check-in colour, and only here. */
const steps = [
  { place: 1, medal: 'gold', riser: 'bg-amber-300 text-amber-950', ring: 'bg-amber-400', height: 'h-16 lg:h-36 lg:in-data-short-screen:h-20', order: 'lg:order-2' },
  { place: 2, medal: 'silver', riser: 'bg-slate-300 text-slate-950', ring: 'bg-slate-400', height: 'h-14 lg:h-28 lg:in-data-short-screen:h-16', order: 'lg:order-1' },
  { place: 3, medal: 'bronze', riser: 'bg-amber-800 text-white', ring: 'bg-amber-700', height: 'h-12 lg:h-20 lg:in-data-short-screen:h-12', order: 'lg:order-3' },
] as const;
/** A step's share of the row on a wide screen, by how many members stand on it (three or more alike). */
const stepWidths = ['lg:grow lg:max-w-sm', 'lg:grow-[2] lg:max-w-3xl', 'lg:grow-[3]'] as const;
/** The bars' rows on a wide screen, filled down one column and then the next: half of up to seven bars, rounded up. */
const barRows = [
  'lg:grid-rows-[auto]',
  'lg:grid-rows-[auto_auto]',
  'lg:grid-rows-[auto_auto_auto]',
  'lg:grid-rows-[auto_auto_auto_auto]',
] as const;

/** The fewest members that crowd a step, when another step or the bars share the board with it. */
const crowd = 7;
/** How a member stands: on a crowded step, smaller on a wide screen, so every member of a long tie still fits a TV. */
const standings = {
  roomy: { member: 'sm:basis-40', avatar: 'large', name: '', count: '', list: '' },
  crowded: { member: 'sm:basis-40 lg:basis-36', avatar: 'crowded', name: ' lg:text-2xl', count: ' lg:text-lg', list: ' lg:gap-2' },
} as const;
type Standing = { readonly [Key in keyof (typeof standings)['roomy']]: (typeof standings)[keyof typeof standings][Key] };

/** A capital's room, other than `M`'s and `W`'s: the one weight a name's first letter is let off. */
const capitalWeight = 1.3;
/** How much room a letter takes against a plain lowercase one: `M` and `W` most, then `m`, `w` and the other capitals. */
const letterWeight = (letter: string) => (wideScript.test(letter) ? 2 : letter === 'M' || letter === 'W' ? 1.7
  : letter === 'm' || letter === 'w' ? 1.4 : letter !== letter.toLowerCase() ? capitalWeight : 1);
/** East Asian wide characters (CJK, kana, Hangul, full-width forms): each is about two plain letters wide. */
const wideScript = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;
/** The most room a name takes before it counts as long: eleven plain lowercase letters. */
const roomLimit = 11;
/** A name this short or shorter is never long, whatever its letters. */
const shortName = 8;
/**
 * Whether a first name is long enough to take extra lines on a step or in a bar: more than eleven letters' room, where
 * capitals and the wide letters count for more, so a name in a wide font still fits a 1080p TV. A name of eight
 * characters or fewer is never long, unless it holds an East Asian wide character (two letters wide).
 */
export function isLongName(firstName: string): boolean {
  const letters = [...firstName];
  // A plain capital first letter counts as plain: most names start with one, which the limit already allows for.
  // A lowercase, M or W start weighs as it is. Wide characters are left out of the short-name guard.
  const room = letters.reduce((sum, letter, index) => sum + (index === 0 && letterWeight(letter) === capitalWeight ? 1 : letterWeight(letter)), 0);
  return (letters.length > shortName || letters.some((letter) => wideScript.test(letter))) && room > roomLimit;
}
const long = (entry: LeaderboardEntry) => isLongName(entry.firstName);
/** The fewest members whose long names are drawn smaller on their step: fewer have room for them. */
const squeeze = 3;
/**
 * The chart when a name on it is long, from `2xl` (96rem, so a 1080p TV): 13rem past the page's column on each side,
 * which that screen has to spare, so names take fewer lines.
 */
const widened = ' 2xl:-mx-52';

/** A member standing on a step: a large avatar ringed in the step's medal, the name and the week's check-ins. */
const standing = (t: Translator, entry: LeaderboardEntry, ring: string, size: Standing, key: number) =>
  h('li', { key: String(key), 'data-place': String(entry.place),
    class: 'flex min-w-0 max-w-64 grow basis-24 flex-col items-center gap-1 text-center ' + size.member },
  h('span', { class: 'inline-flex rounded-full p-1 ' + ring }, avatar(entry, size.avatar)),
  h('span', { class: 'w-full break-words text-lg font-semibold sm:text-3xl' + size.name }, entryName(t, entry)),
  h('span', { class: 'text-base tabular-nums sm:text-2xl' + size.count }, checkinsText(t, entry.count)));

/**
 * The top three places on their steps. Members sharing a place share its step, and a place nobody holds (silver after a
 * tie for first) has none. A phone or an upright tablet stacks the steps, first place on top, so a long tie has the
 * whole width; a wide screen sets second, first and third side by side, drawing a crowded step's members smaller. A
 * step holding the whole board has the full width to itself and is never crowded. A step of three or more that is not
 * crowded but holds a long name draws only its names smaller there.
 */
function podium(t: Translator, entries: readonly LeaderboardEntry[]) {
  return h('div', { class: 'flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-center', 'data-podium': '' },
    ...steps.map((step) => {
      const members = entries.filter((entry) => entry.place === step.place);
      if (members.length === 0) return null;
      const crowded = members.length >= crowd && members.length < entries.length;
      const squeezed = !crowded && members.length >= squeeze && members.some(long);
      const size = crowded ? standings.crowded : squeezed ? { ...standings.roomy, name: standings.crowded.name } : standings.roomy;
      return h('div', { key: step.medal, 'data-step': String(step.place), 'data-medal': step.medal, ...(crowded ? { 'data-crowded': '' } : {}),
        class: `flex min-w-0 flex-col gap-2 lg:min-w-44 lg:basis-0 ${stepWidths[Math.min(members.length, stepWidths.length) - 1]} ${step.order}` },
      h('ul', { class: 'm-0 flex list-none flex-wrap items-end justify-center gap-2 p-0 sm:gap-4' + size.list },
        ...members.map((entry, index) => standing(t, entry, step.ring, size, index))),
      h('div', { class: `flex items-center justify-center rounded-t-xl text-3xl font-bold tabular-nums lg:text-6xl lg:in-data-short-screen:text-4xl ${step.height} ${step.riser}` },
        boardText(t, 'place', { place: step.place })));
    }));
}

/** A bar as long as `count` is against the leader's: an SVG width, since the page's policy allows no inline style. */
const bar = (count: number, leader: number) =>
  h('svg', { class: 'block h-3 w-full overflow-hidden rounded-full bg-muted sm:h-5 lg:h-4 ' + checkinColour.text, focusable: 'false' },
    h('rect', { width: `${Math.round(count / leader * 1000) / 10}%`, height: '100%', fill: 'currentColor', 'data-bar': '' }));

/**
 * Places four and below: a row each, every bar on a track of the same length, which the leader's count would fill. A
 * wide screen sets them in two columns, so a TV shows all ten places.
 */
function bars(t: Translator, entries: readonly LeaderboardEntry[], leader: number) {
  return h('ol', { class: `m-0 grid list-none grid-cols-1 gap-2 p-0 sm:gap-3 lg:grid-flow-col lg:grid-cols-2 lg:gap-2 ${pagedColumns} `
    + barRows[Math.ceil(entries.length / 2) - 1], 'data-bars': '', 'data-page-rows': '', [stackable]: '' },
  ...entries.map((entry, index) => h('li', { key: String(index), 'data-place': String(entry.place),
    class: 'flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-2 text-card-foreground sm:px-4 sm:py-3 lg:py-1.5 ' + pageRow + ' ' + stackedRow },
  h('span', { class: 'w-9 shrink-0 text-xl font-bold tabular-nums sm:w-12 sm:text-3xl' }, boardText(t, 'place', { place: entry.place })),
  avatar(entry),
  h('span', { class: 'flex min-w-0 flex-1 flex-col gap-1' },
    h('span', { class: 'flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:justify-between sm:gap-4' },
      h('span', { class: 'min-w-0 break-words text-xl font-semibold sm:text-3xl lg:text-2xl' }, entryName(t, entry)),
      h('span', { class: 'shrink-0 text-base tabular-nums sm:text-2xl' }, checkinsText(t, entry.count))),
    bar(entry.count, leader)))));
}

/**
 * The Podium board: the top three places on gold, silver and bronze steps with large avatars, the places below as bars
 * measured against the leader's count. Screen readers get the places as text instead.
 */
export const podiumBoard: BoardRenderer = ({ board, t }) => {
  const [leader] = board.entries;
  if (!leader) return emptyBoard(t);
  const below = board.entries.filter((entry) => entry.place > steps.length);
  const wide = board.entries.some(long);
  return h('div', null,
    h('div', { class: 'space-y-4 sm:space-y-6 lg:space-y-3' + (wide ? widened : ''), 'aria-hidden': 'true', 'data-chart': '',
      ...(wide ? { 'data-wide': '' } : {}) },
      podium(t, board.entries), below.length === 0 ? null : bars(t, below, leader.count)),
    placesText(t, board));
};
