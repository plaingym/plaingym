// SPDX-License-Identifier: AGPL-3.0-only
// A request's language (the middleware, and `withPrincipalLanguage` for a principal resolved after it; a principal's
// own language read with it is carried by `carryOwnLanguage`), what becomes of
// the switcher's choice once its visitor is signed in (`preferSavedLanguage`, `signInChoice`), a person's
// locale for what is addressed to them (`personLocale`, run with `withLocale`), and translators built at module scope
// that read the current language on each call. The current locale itself lives in `context-locale.ts`.
import { eq } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import { forGym, members, staffProfiles } from '@plaingym/db';
import {
  createTranslator, englishLanguage, formattingLocale, languagePacks, listedLanguage, resolveLanguage,
  type LanguagePack, type LocaleCatalog, type Translator,
} from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { deleteAppCookie, readAppCookie, setAppCookie } from './cookies.js';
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
/**
 * The mark the sign-in page's switcher leaves beside its choice, for an hour: the tag it chose. The page writes it itself
 * (`features/account/language.tsx` in the web app), so a `?lang=` link, which only sets `lang`, never leaves one.
 */
export const signInChoiceCookie = 'lang_choice';

/** The signed-in person's own language in this gym, or null to follow the gym's. */
export type OwnLanguage = (gymId: string, principal: Principal) => Promise<string | null | undefined>;

/**
 * Saved languages read with the principal they belong to, by the read that loaded it, keyed by that principal object:
 * the request's own, made for it alone, so a value never outlives its request or reaches another.
 */
const carriedLanguages = new WeakMap<Principal, { readonly gymId: string; readonly language: string | null }>();

/**
 * Records `principal`'s own language in `gymId`, read inside that gym's scope by the same read that loaded the
 * principal, so `createOwnLanguageReader` answers for it without a read of its own. Returns the principal. The value is
 * the one saved when the request began: a route that saves the person's language and needs the new one later in the
 * same request uses the value it saved, not the reader.
 */
export function carryOwnLanguage<P extends Principal>(principal: P, gymId: string, language: string | null | undefined): P {
  carriedLanguages.set(principal, { gymId, language: language ?? null });
  return principal;
}

/**
 * Reads a staff user's language from their profile, and a member's (or a signed link's member's) from the member, in
 * one short read; anyone else has none. A principal loaded with its language (`carryOwnLanguage`) needs no read, in the
 * gym it was read in.
 */
export function createOwnLanguageReader(scope: typeof forGym = forGym): OwnLanguage {
  return async (gymId, principal) => {
    const carried = carriedLanguages.get(principal);
    if (carried?.gymId === gymId) return carried.language;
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
 * The visitor's switcher choice: a listed tag in `?lang=` (`asked`), and `chosen`, that tag or else the `lang` cookie's.
 * Neither while the gym has the switcher off, or on the kiosk.
 */
function switcherChoice(context: Context<RequestEnvironment>, packs: readonly LanguagePack[]) {
  const { gym, principal } = context.get('context');
  if (gym.languageSwitcher === false || principal.kind === 'kiosk') return {};
  const asked = listedLanguage(context.req.query('lang'), packs);
  return { asked, chosen: asked ?? listedLanguage(readAppCookie(context, languageCookie), packs) };
}

/**
 * The language the sign-in page's switcher chose, while the browser still holds that choice: the `lang` cookie's listed
 * tag, when the mark beside it names the same one. Undefined for a choice made any other way, such as a `?lang=` link,
 * and while the gym has the switcher off or on the kiosk. Only this choice is saved as a person's own after sign-in.
 */
export function signInChoice(context: Context<RequestEnvironment>, packs: readonly LanguagePack[] = languagePacks): string | undefined {
  const { gym, principal } = context.get('context');
  if (gym.languageSwitcher === false || principal.kind === 'kiosk') return undefined;
  const kept = listedLanguage(readAppCookie(context, languageCookie), packs);
  return kept && listedLanguage(readAppCookie(context, signInChoiceCookie), packs) === kept ? kept : undefined;
}

/** Expires the browser's switcher choice and the sign-in page's mark, so the saved or gym's language applies from now on. */
export function forgetSwitcherChoice(context: Context<RequestEnvironment>): void {
  deleteAppCookie(context, languageCookie);
  if (readAppCookie(context, signInChoiceCookie) !== undefined) deleteAppCookie(context, signInChoiceCookie);
}

/**
 * A language saved for a login wins over a switcher choice left in the browser, such as one made on the sign-in page: a
 * signed-in person who has a listed one gets that choice expired, and their locale is returned for this answer. Call it
 * from the reads a signed-in page starts with. Undefined, changing nothing, when the request asks with `?lang=` (that
 * page keeps what it asked for), when the browser holds no choice or the gym has the switcher off, and for anyone with
 * none saved, who keeps the browser's choice.
 */
export async function preferSavedLanguage(context: Context<RequestEnvironment>,
  options: LanguageMiddlewareOptions = {}): Promise<Locale | undefined> {
  const packs = options.packs ?? languagePacks;
  const { asked, chosen } = switcherChoice(context, packs);
  if (asked || !chosen) return undefined;
  const { gym, principal } = context.get('context');
  const saved = listedLanguage(await (options.ownLanguage ?? createOwnLanguageReader())(gym.gymId, principal), packs);
  if (!saved) return undefined;
  forgetSwitcherChoice(context);
  return personLocale(saved, gym, packs);
}

/**
 * Sets the request's language and formatting locale for the context's principal and runs `next` in them: the switcher's
 * choice, else that person's own language, else the gym's.
 */
async function runInRequestLanguage<T>(context: Context<RequestEnvironment>, chosen: string | undefined,
  ownLanguage: OwnLanguage, packs: readonly LanguagePack[], next: () => Promise<T>): Promise<T> {
  const current = context.get('context');
  const own = chosen ? undefined : await ownLanguage(current.gym.gymId, current.principal);
  const locale = personLocale(chosen ?? own, current.gym, packs);
  context.set('context', { ...current, language: locale.language, formattingLocale: locale.formattingLocale });
  return withLocale(locale, next);
}

/**
 * Sets the request's language and formatting locale, after gym resolution and the session. The order: a listed tag in
 * `?lang=` (which also sets the `lang` cookie), the `lang` cookie, the signed-in person's own language, the gym's. An
 * unknown or unshipped tag is ignored; while the gym has the switcher off, and on the kiosk, `?lang=` and the cookie are
 * ignored. Formats use the chosen language with the gym's country.
 */
export function createLanguageMiddleware(options: LanguageMiddlewareOptions = {}): MiddlewareHandler<RequestEnvironment> {
  const ownLanguage = options.ownLanguage ?? createOwnLanguageReader(), packs = options.packs ?? languagePacks;
  const middleware: MiddlewareHandler<RequestEnvironment> = async (context, next) => {
    if (!(context.get('context').gym as GymContext | undefined)) return next();
    const { asked, chosen } = switcherChoice(context, packs);
    if (asked) setAppCookie(context, languageCookie, asked, { path: '/', sameSite: 'Lax', httpOnly: true, maxAge: cookieAge });
    await runInRequestLanguage(context, chosen, ownLanguage, packs, next);
  };
  builtWith.set(middleware, { ownLanguage, packs });
  return middleware;
}

const builtWith = new WeakMap<MiddlewareHandler<RequestEnvironment>, Required<LanguageMiddlewareOptions>>();
/**
 * The reader and packs a language middleware was built with, for the paths it never runs on (`core/app.ts`); the
 * defaults for a handler `createLanguageMiddleware` didn't make.
 */
export function languageOptions(middleware: MiddlewareHandler<RequestEnvironment>): Required<LanguageMiddlewareOptions> {
  return builtWith.get(middleware) ?? { ownLanguage: createOwnLanguageReader(), packs: languagePacks };
}

/**
 * Sets the request's language again and runs `next` in it, for a route that learns who the request is for only after
 * the language middleware has run, such as from a signed link's bearer. Call it once the context holds that principal.
 * The order and the switcher's rules are the middleware's, with `ownLanguage` read for the new principal; it sets no
 * cookie, since the middleware has already kept a `?lang=` choice. The auth paths, which the language middleware never
 * runs on, get their language from it too (`inAuthLanguage` and the session middleware, `infra/auth/middleware.ts`).
 */
export function withPrincipalLanguage<T>(context: Context<RequestEnvironment>, next: () => Promise<T>,
  options: LanguageMiddlewareOptions = {}): Promise<T> {
  const packs = options.packs ?? languagePacks;
  return runInRequestLanguage(context, switcherChoice(context, packs).chosen,
    options.ownLanguage ?? createOwnLanguageReader(), packs, next);
}
