// SPDX-License-Identifier: AGPL-3.0-only
// A request's language (the middleware), a person's locale for what is addressed to them (`personLocale`, run with
// `withLocale`), and translators built at module scope that read the current language on each call. The current
// locale itself lives in `context-locale.ts`.
import { eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { forGym, members, staffProfiles } from '@plaingym/db';
import {
  createTranslator, englishLanguage, formattingLocale, languagePacks, listedLanguage, resolveLanguage,
  type LanguagePack, type LocaleCatalog, type Translator,
} from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { readAppCookie, setAppCookie } from './cookies.js';
import type { GymContext, Principal, RequestEnvironment } from './context.js';
import { currentLocale, withLocale, type Locale } from './context-locale.js';

export {
  currentFormattingLocale, currentLanguage, currentLocale, withDefaultLocale, withLocale, type Locale,
} from './context-locale.js';

/** The gym fields a person's locale depends on: its language and country (absent reads as English with no country). */
export type GymLocale = Pick<GymContext, 'language' | 'region'>;

/** A person's locale: their own language, else the gym's, else English; formats from the gym's country. */
export function personLocale(own: string | null | undefined, gym: GymLocale, packs: readonly LanguagePack[] = languagePacks): Locale {
  const language = resolveLanguage([own, gym.language], packs);
  return { language, formattingLocale: formattingLocale(language, gym.region) };
}

/**
 * A translator that reads the current locale on each call: the language's catalog, with `english` for whatever that
 * catalog lacks, and a numeric `count` shown in the formatting locale. Build it at module scope, as `createTranslator`
 * was: `createContextTranslator({ 'area/part': messages })`, or with no argument for every English namespace.
 */
export function createContextTranslator(english: LocaleCatalog = locales.en ?? {},
  catalogs: Readonly<Record<string, LocaleCatalog>> = locales): Translator {
  // One per language and formatting locale: a listed pack's tag with a gym's country, so there are only so many.
  const built = new Map<string, Translator>();
  const translator = ({ language, formattingLocale: formats }: Locale) => {
    const key = `${language} ${formats}`;
    let found = built.get(key);
    if (!found) {
      const catalog = language === englishLanguage || !Object.hasOwn(catalogs, language) ? undefined : catalogs[language];
      found = catalog ? createTranslator(catalog, { language, fallback: english, formattingLocale: formats })
        : createTranslator(english, { formattingLocale: formats });
      built.set(key, found);
    }
    return found;
  };
  return (key, values) => translator(currentLocale())(key, values);
}

/** The cookie a visitor's switcher choice is kept in: a listed language tag, first-party, for a year, nothing personal. */
export const languageCookie = 'lang';
const cookieAge = 365 * 24 * 60 * 60;

/** The signed-in person's own language in this gym, or null to follow the gym's. */
export type OwnLanguage = (gymId: string, principal: Principal) => Promise<string | null | undefined>;

/**
 * Reads a staff user's language from their profile, and a member's (or a signed link's member's) from the member, in
 * one short read; anyone else has none.
 */
export function createOwnLanguageReader(scope: typeof forGym = forGym): OwnLanguage {
  return async (gymId, principal) => {
    if (principal.kind === 'staff') {
      const [profile] = await scope(gymId, (tx) => tx.select({ language: staffProfiles.language }).from(staffProfiles)
        .where(eq(staffProfiles.userId, principal.userId)).limit(1));
      return profile?.language;
    }
    const memberId = principal.kind === 'member' ? principal.scope.memberId
      : principal.kind === 'signed_link' && 'memberId' in principal.link ? principal.link.memberId : undefined;
    if (!memberId) return null;
    const [member] = await scope(gymId, (tx) => tx.select({ language: members.language }).from(members)
      .where(eq(members.id, memberId)).limit(1));
    return member?.language;
  };
}

export interface LanguageMiddlewareOptions {
  /** The signed-in person's own language; reads it from the gym's database by default. */
  readonly ownLanguage?: OwnLanguage;
  /** The listed packs; `locales/languages.json` by default. */
  readonly packs?: readonly LanguagePack[];
}

/**
 * Sets the request's language and formatting locale, after gym resolution and the session. The order: a listed tag in
 * `?lang=` (which also sets the `lang` cookie), the `lang` cookie, the signed-in person's own language, the gym's. An
 * unknown or unshipped tag is ignored; while the gym has the switcher off, and on the kiosk, `?lang=` and the cookie are
 * ignored. Formats use the chosen language with the gym's country.
 */
export function createLanguageMiddleware(options: LanguageMiddlewareOptions = {}): MiddlewareHandler<RequestEnvironment> {
  const ownLanguage = options.ownLanguage ?? createOwnLanguageReader(), packs = options.packs ?? languagePacks;
  return async (context, next) => {
    const current = context.get('context'), gym = current.gym as GymContext | undefined;
    if (!gym) return next();
    const switcher = gym.languageSwitcher !== false && current.principal.kind !== 'kiosk';
    const chosen = switcher ? listedLanguage(context.req.query('lang'), packs) : undefined;
    if (chosen) setAppCookie(context, languageCookie, chosen, { path: '/', sameSite: 'Lax', httpOnly: true, maxAge: cookieAge });
    const kept = switcher && !chosen ? listedLanguage(readAppCookie(context, languageCookie), packs) : undefined;
    const own = (chosen ?? kept) ? undefined : await ownLanguage(gym.gymId, current.principal);
    const locale = personLocale(chosen ?? kept ?? own, gym, packs);
    context.set('context', { ...current, language: locale.language, formattingLocale: locale.formattingLocale });
    await withLocale(locale, next);
  };
}
