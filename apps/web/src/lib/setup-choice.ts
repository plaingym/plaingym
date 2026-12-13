// SPDX-License-Identifier: AGPL-3.0-only
// The setup wizard's country screen runs before the gym exists, so its choice (country, language, currency) is kept in
// the browser until the gym details step saves it. The page's language reads it on `/setup` (`startPageLanguage`), so
// the wizard turns to the chosen language at once.
import { countries, listedLanguage } from '@plaingym/shared';

export interface SetupChoice {
  /** A listed language pack's tag. */
  readonly language: string;
  /** ISO 3166 alpha-2 country, once chosen on the country screen. */
  readonly region?: string;
  /** ISO 4217 currency in capitals, once chosen on the country screen. */
  readonly currency?: string;
}

export interface CountryChoice extends SetupChoice {
  readonly region: string;
  readonly currency: string;
}

/** Whether the kept choice includes a country and currency from the country screen (not just the start screen's language). */
export const hasCountryChoice = (choice: SetupChoice | null): choice is CountryChoice =>
  Boolean(choice?.region && choice?.currency);

const storageKey = 'setup.country';
type Reader = Pick<Storage, 'getItem'>;
const storage = (): Storage | undefined => { try { return window.localStorage; } catch { return undefined; } };

/** The kept choice, or null when there is none or it no longer names a listed language (and country and currency when set). */
export function readSetupChoice(from: Reader | undefined = storage()): SetupChoice | null {
  try {
    const value = JSON.parse(from?.getItem(storageKey) ?? 'null') as Partial<Record<keyof SetupChoice, unknown>> | null;
    const { region, language, currency } = value ?? {};
    const listed = typeof language === 'string' ? listedLanguage(language) : undefined;
    if (!listed) return null;
    if (region === undefined && currency === undefined) return { language: listed };
    if (typeof region !== 'string' || !/^[A-Z]{2}$/.test(region) || !Object.hasOwn(countries, region)) return null;
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
    return { region, language: listed, currency };
  } catch {
    return null;
  }
}

/** Keeps the choice; false when this browser can't (storage full or off), so only the open wizard holds it. */
export function saveSetupChoice(choice: SetupChoice): boolean {
  try {
    const store = storage();
    if (!store) return false;
    store.setItem(storageKey, JSON.stringify(choice));
    return true;
  } catch {
    return false;
  }
}

/** Whether setup no longer uses the choice: the gym details step is done, or setup is complete. */
export const pastGymDetails = (status: { readonly currentStep: number; readonly completed: boolean }) =>
  status.completed || status.currentStep > 2;

/** Forgets the choice once the gym holds its own (the gym details saved it, or a restore brought the backup's). */
export function clearSetupChoice(): void {
  try { storage()?.removeItem(storageKey); } catch { /* storage off */ }
}

/** Where the wizard keeps, for this tab, the job of a restore it started. */
export const restoreJobKey = 'setup.restore';
/** Whether this tab has a restore the wizard started and hasn't seen end. */
export function restoreStarted(): boolean {
  try { return window.sessionStorage.getItem(restoreJobKey) !== null; } catch { return false; }
}

/** Whether `pathname` is the setup wizard's page. */
export const isSetupPath = (pathname: string) => /^\/setup(?:[/?#]|$)/.test(pathname);
