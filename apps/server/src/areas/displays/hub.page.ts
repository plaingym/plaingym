// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { BrandScheme } from '@plaingym/shared/brand';
import { currentLanguage } from '../../core/context-locale.js';
import type { DisplayTile } from './tiles.js';

/** Display pages load their styles, fonts and images from the app only and run no script of their own here. */
export const displayPageDirectives = ["default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "connect-src 'self'", "img-src 'self' data:",
  "base-uri 'none'", "form-action 'self'", "frame-src 'self'", "frame-ancestors 'none'"];

/**
 * The shared shell of the display link's pages, sized for a tablet or TV across the room and still usable on a phone.
 * A wide screen sets the gym's name and the page's title on one line, with less space around the content, so a board
 * has more of a TV's height. It carries `noindex` and `no-referrer` beside the response headers, and the source code
 * link every public page shows. `<html lang>` is the current language, which the display routes set to the gym's.
 */
/** `scheme` fixes the light or dark look the gym chose for its displays; without it the screen follows the device. */
export function displayLayout(input: { gymName: string; scheme?: BrandScheme | undefined; title: string; t: Translator; content: ReturnType<typeof h>; head?: ReturnType<typeof h>[] }) {
  return '<!doctype html>' + h('html', { lang: currentLanguage(), class: input.scheme ?? 'theme-system' },
    h('head', null, h('meta', { charset: 'utf-8' }), h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('meta', { name: 'color-scheme', content: input.scheme ?? 'light dark' }), h('meta', { name: 'robots', content: 'noindex, nofollow' }),
      h('meta', { name: 'referrer', content: 'no-referrer' }), h('title', null, input.title + ' · ' + input.gymName),
      h('link', { rel: 'stylesheet', href: '/public/pages/styles.css' }), h('link', { rel: 'stylesheet', href: '/public/pages/theme.css?screen=display' }),
      ...(input.head ?? [])),
    h('body', { class: 'm-0 min-h-screen bg-background text-foreground' },
      h('main', { class: 'mx-auto w-full max-w-6xl space-y-6 px-4 py-6 sm:px-8 sm:py-10 lg:space-y-3 lg:py-4' },
        h('header', { class: 'space-y-1 lg:flex lg:flex-wrap lg:items-baseline lg:justify-between lg:gap-x-8 lg:space-y-0' },
          h('p', { class: 'min-w-0 break-words text-lg font-semibold sm:text-2xl' }, input.gymName),
          h('h1', { class: 'min-w-0 break-words text-3xl font-bold sm:text-5xl lg:text-4xl' }, input.title)),
        input.content,
        h('footer', { class: 'flex flex-wrap gap-3 pt-4 text-lg lg:pt-0 lg:text-2xl' },
          h('a', { href: '/source', class: 'inline-flex min-h-11 items-center underline', rel: 'noreferrer' }, input.t('displays/link:source')))))).toString();
}

/** The display hub: a tile for each page the link opens, or "nothing to show yet". */
export function hubPage(input: { gymName: string; scheme?: BrandScheme | undefined; tiles: readonly DisplayTile[]; t: Translator }) {
  const { t } = input;
  const content = input.tiles.length === 0
    ? h('section', { class: 'space-y-2 rounded-xl border border-border bg-card p-6 sm:p-10' },
      h('h2', { class: 'text-2xl font-semibold sm:text-4xl' }, t('displays/link:hubEmpty')),
      h('p', { class: 'text-xl sm:text-2xl' }, t('displays/link:hubEmptyHelp')))
    : h('nav', { 'aria-label': t('displays/link:hubTiles') },
      h('ul', { class: 'grid list-none grid-cols-1 gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3' },
        ...input.tiles.map((tile) => h('li', { key: tile.id },
          h('a', { href: tile.href, 'data-kind': tile.kind,
            class: 'flex min-h-32 flex-col justify-center gap-2 rounded-xl border border-border bg-card p-6 text-card-foreground no-underline hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring' },
            h('span', { class: 'break-words text-2xl font-semibold sm:text-3xl' }, tile.title),
            tile.detail ? h('span', { class: 'text-lg text-muted-foreground sm:text-2xl' }, tile.detail) : null)))));
  return displayLayout({ gymName: input.gymName, scheme: input.scheme, title: t('displays/link:hubTitle'), t, content });
}
