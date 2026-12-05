// SPDX-License-Identifier: AGPL-3.0-only
// The language switcher of the server-rendered pages: plain `?lang=` links, no script. The language middleware reads the
// parameter and keeps the choice in the `lang` cookie. The shared public stylesheet is built from the classes in this
// file (`public/links/styles.build.mjs`).
import { jsx as h } from 'hono/jsx';
import type { Context } from 'hono';
import { languagePacks, listedLanguage, type LanguagePack } from '@plaingym/shared';
import { readAppCookie } from '../core/cookies.js';
import type { RequestEnvironment } from '../core/context.js';
import { currentLanguage } from '../core/context-locale.js';
import { languageCookie } from '../core/language.js';

export interface LanguageChoice {
  readonly tag: string;
  /** The language's name in its own language. */
  readonly name: string;
  readonly href: string;
  readonly current: boolean;
}

/** Whether this request may choose a language: the gym allows the switcher, and the request isn't a kiosk's. */
export function switcherOn(context: Context<RequestEnvironment>): boolean {
  const { gym, principal } = context.get('context');
  return gym.languageSwitcher !== false && principal.kind !== 'kiosk';
}

/**
 * The language the visitor chose with the switcher: a listed tag in `?lang=`, else in the `lang` cookie. Undefined when
 * they chose none or the gym has the switcher off.
 */
export function visitorLanguage(context: Context<RequestEnvironment>): string | undefined {
  if (!switcherOn(context)) return undefined;
  return listedLanguage(context.req.query('lang')) ?? listedLanguage(readAppCookie(context, languageCookie));
}

/**
 * The switcher's links for this page, or undefined while the gym has it off. They lead to the request's path, without
 * its query; a page that needs a query to show again, or one answered to a form post, gives `path`, the address that
 * shows it.
 */
export function languageChoices(context: Context<RequestEnvironment>, path?: string,
  packs: readonly LanguagePack[] = languagePacks): readonly LanguageChoice[] | undefined {
  if (!switcherOn(context) || packs.length < 2) return undefined;
  const url = new URL(context.req.url), target = new URL(path ?? url.pathname, url);
  return packs.map(pack => {
    const query = new URLSearchParams(target.search);
    query.set('lang', pack.tag);
    return { tag: pack.tag, name: pack.name, href: target.pathname + '?' + query.toString(), current: pack.tag === currentLanguage() };
  });
}

const link = 'inline-flex min-h-11 items-center underline';
/** The switcher as a page's footer shows it; nothing without choices. */
export function languageSwitcher(choices: readonly LanguageChoice[] | undefined, label: string) {
  return choices ? h('nav', { 'aria-label': label, class: 'w-full' }, h('ul', { class: 'flex flex-wrap gap-x-4' },
    ...choices.map(choice => h('li', null, h('a', { href: choice.href, lang: choice.tag, hreflang: choice.tag,
      'aria-current': choice.current ? 'true' : undefined, class: choice.current ? link + ' font-semibold' : link }, choice.name))))) : null;
}
