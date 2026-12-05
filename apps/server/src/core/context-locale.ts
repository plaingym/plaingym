// SPDX-License-Identifier: AGPL-3.0-only
// The language and formats of the request or job being served. The language middleware (`language.ts`) sets them for a
// request; a job runner starts each job in English (`withDefaultLocale`), and anything addressed to a person runs in
// that person's language through `withLocale`, never inheriting the request's or job's.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Locale {
  /** A listed language pack's tag: the language text is shown in. */
  readonly language: string;
  /** The locale dates, numbers and money are formatted in (`formattingLocale` in `@plaingym/shared`). */
  readonly formattingLocale: string;
}
const english: Locale = Object.freeze({ language: 'en', formattingLocale: 'en' });
const storage = new AsyncLocalStorage<Locale>();

/** The current request's or job's locale; English outside both. */
export function currentLocale(): Locale {
  return storage.getStore() ?? english;
}
export const currentLanguage = (): string => currentLocale().language;
export const currentFormattingLocale = (): string => currentLocale().formattingLocale;

/**
 * Runs `fn` in `locale`: what it renders, the `currentLanguage()` its translators read included, follows it until `fn`
 * (and the work it awaits) ends. Anything addressed to a person runs in that person's `personLocale(...)` (`language.ts`).
 */
export function withLocale<T>(locale: Locale, fn: () => T): T {
  return storage.run(locale, fn);
}
/** Runs `fn` in English whatever the caller's locale: the job runners start each job here, so no request's language leaks in. */
export function withDefaultLocale<T>(fn: () => T): T {
  return storage.run(english, fn);
}
