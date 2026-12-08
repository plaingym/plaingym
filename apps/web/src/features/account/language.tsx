// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQuery, type UseMutationResult } from '@tanstack/react-query';
import { englishLanguage, languagePacks, resolveLanguage } from '@plaingym/shared';
import { useBootstrap } from '../../app/context.js';
import { Label } from '../../components/ui/label.js';
import { Select } from '../../components/ui/select.js';
import { pageLanguage, t } from '../../lib/i18n.js';
import { accountKey, createAccountClient, type AccountClient } from './client.js';

const text = (key: string, values?: Record<string, string>) => t('shell/language:' + key, values);
/** A pack's name in its own language, as `locales/languages.json` lists it. */
export const languageName = (tag: string) => languagePacks.find(pack => pack.tag === tag)?.name ?? tag;

/** The gym's own language, and whether its visitors and members may choose another (the switcher; on unless the gym turned it off). */
export function useGymLanguage() {
  const gym = useBootstrap().data?.gym;
  return { gymLanguage: gym?.language ?? englishLanguage, switcher: gym?.languageSwitcher !== false };
}

/**
 * The switcher choice this browser keeps for a signed-in person with no language saved, such as the sign-in page's: the
 * server then answers the page in it, not in the gym's. Null when the answer is the gym's own language. It means that
 * only for someone with none saved.
 */
function useKeptLanguage(): string | null {
  const bootstrap = useBootstrap().data;
  const answered = bootstrap?.language;
  return answered && answered !== resolveLanguage([bootstrap.gym.language]) ? answered : null;
}

/**
 * A select's options for a language: each shipped pack in its own name, after the stored tag when no pack has it, named
 * by that tag, so the select never shows another language in its place. That option has no `lang`: its text is the tag
 * itself, and a stored tag need not name a language a browser knows.
 */
export function LanguageOptions({ stored }: { stored: string | null | undefined }) {
  const unlisted = stored && !languagePacks.some(pack => pack.tag === stored) ? stored : undefined;
  return <>
    {unlisted && <option value={unlisted}>{unlisted}</option>}
    {languagePacks.map(pack => <option key={pack.tag} value={pack.tag} lang={pack.tag}>{pack.name}</option>)}
  </>;
}

/**
 * What "no language saved" means for a member: the gym's default, or, for one converted from a lead who chose a language
 * on a public form (`fallback`), that language, which their notices go out in.
 */
export function defaultLanguageLabel(gymLanguage: string, fallback?: string | null) {
  return fallback ? text('gymDefaultFromForm', { language: languageName(fallback) }) : text('gymDefault', { language: languageName(gymLanguage) });
}

/** The value of the option for the choice the browser keeps; no language tag has a space. */
const keptValue = 'this browser';
/** A pack's name without its region, so it fits a phone's menu beside a few more words; in full if another pack shares it. */
function shortLanguageName(tag: string) {
  const name = languageName(tag), short = name.split(' (')[0]!;
  return languagePacks.filter(pack => pack.name.split(' (')[0] === short).length > 1 ? name : short;
}

/**
 * The language choices: the gym's default, naming its language (null, so the person follows the gym if it changes), then
 * `LanguageOptions`. A visitor's switcher leaves the gym's default out: a visitor has nothing saved to clear. `fallback`
 * is the language notices use while none is saved (a member's lead's), named by the default option. `kept` adds an option
 * for the choice the browser keeps, shown as the current one while `chosen`; choosing it changes nothing.
 */
export function LanguageSelect({ label, value, onChange, disabled = false, hint, gymDefault = true, fallback, kept }: {
  label: string; value: string | null; onChange(language: string | null): void; disabled?: boolean; hint?: ReactNode; gymDefault?: boolean; fallback?: string | null;
  kept?: { language: string; chosen: boolean } | undefined;
}) {
  const id = useId(), hintId = useId(), { gymLanguage } = useGymLanguage();
  return <div className="min-w-0 space-y-2">
    <Label htmlFor={id}>{label}</Label>
    {/* With the kept option, less padding, so its whole text shows in a phone's menu in the widest fonts. */}
    <Select id={id} value={kept?.chosen ? keptValue : value ?? ''} disabled={disabled} aria-describedby={hint ? hintId : undefined}
      className={kept ? 'px-1.5' : undefined}
      onChange={event => { if (event.target.value !== keptValue) onChange(event.target.value || null); }}>
      {gymDefault && <option value="">{defaultLanguageLabel(gymLanguage, fallback)}</option>}
      {kept && <option value={keptValue}>{text('thisBrowser', { language: shortLanguageName(kept.language) })}</option>}
      <LanguageOptions stored={value} />
    </Select>
    {hint && <p id={hintId} className="text-sm text-muted-foreground">{hint}</p>}
  </div>;
}

type PageLocation = Pick<Location, 'pathname' | 'search' | 'hash'>;
/** This page's address without the switcher's `?lang=`, or with a visitor's choice in it. */
export function languageAddress(location: PageLocation, chosen?: string) {
  const params = new URLSearchParams(location.search);
  params.delete('lang');
  if (chosen) params.set('lang', chosen);
  const query = params.toString();
  return location.pathname + (query ? '?' + query : '') + location.hash;
}
/**
 * Loads the page again in its new language: with no choice, the person's saved one (the server cleared the browser's
 * switcher choice when it saved it); with one, a visitor's, which the server keeps in its cookie.
 */
export function reloadInto(chosen?: string, location: PageLocation & Pick<Location, 'assign' | 'reload'> = window.location) {
  const target = languageAddress(location, chosen);
  if (target === location.pathname + location.search + location.hash) location.reload();
  else location.assign(target);
}

/** The account menu's language section, laid out like its theme choice. */
export function MenuLanguage({ children }: { children: ReactNode }) {
  return <div className="mx-1 my-2 min-w-0 space-y-2 border-y border-border px-1 py-2">{children}</div>;
}
/** The status line under a language choice: saving, then the page reloads; a failure says so. */
export function LanguageSaveStatus({ pending, failed }: { pending: boolean; failed: boolean }) {
  return <>
    <p role="status" className={pending ? 'text-sm text-muted-foreground' : 'sr-only'}>{pending ? text('saving') : ''}</p>
    {failed && <p role="alert" className="text-sm text-destructive">{text('failed')}</p>}
  </>;
}

/**
 * Marks a choice made with the sign-in page's switcher, for an hour, beside the `lang` cookie the server keeps from
 * `?lang=`: only a marked choice is saved as a member's own after sign-in (the server's `signInChoiceCookie`). The server
 * reads the `__Host-` name on an HTTPS install and the plain one in development, so both are written; a browser on plain
 * HTTP refuses the first.
 */
function markSignInChoice(language: string) {
  const mark = 'lang_choice=' + encodeURIComponent(language) + '; Path=/; Max-Age=3600; SameSite=Lax';
  document.cookie = mark;
  document.cookie = '__Host-' + mark + '; Secure';
}

/**
 * A visitor's switcher (signed out, or a login with no member of its own): the page reloads in the chosen language, which
 * the server keeps in the browser's `lang` cookie. `signIn` is the sign-in page's, whose choice is marked as one to keep
 * after signing in. Hidden while the gym has the switcher off.
 */
export function VisitorLanguageChoice({ location, signIn = false }: {
  location?: PageLocation & Pick<Location, 'assign' | 'reload'> | undefined; signIn?: boolean;
}) {
  const { switcher } = useGymLanguage(), [leaving, setLeaving] = useState(false);
  if (!switcher) return null;
  return <LanguageSelect label={text('label')} value={pageLanguage()} gymDefault={false} disabled={leaving}
    onChange={language => {
      if (!language || language === pageLanguage()) return;
      setLeaving(true);
      if (signIn) markSignInChoice(language);
      reloadInto(language, location);
    }} />;
}

/**
 * After a sign-in that stayed in this page: a page shows the one language it loaded, so when the signed-in reads answer
 * in another (`answered`, such as the login's saved language), `destination` is loaded as a page of its own, in place of
 * this one. Returns whether it was.
 */
export function openInAnsweredLanguage(answered: string | undefined, destination: string,
  location: Pick<Location, 'replace'> = window.location): boolean {
  if (!answered || answered === pageLanguage()) return false;
  location.replace(destination);
  return true;
}

/**
 * An account menu's choice of one's own language: `saved`, or with none the choice the browser keeps, as an option of its
 * own, so that language can be saved from the plain one and the gym's default chosen over it. It reads the bootstrap, so
 * render it only once there is a saved value to show.
 */
export function OwnLanguageMenu({ saved, save, hint, fallback = null }: {
  saved: string | null; hint?: ReactNode; fallback?: string | null;
  save: Pick<UseMutationResult<unknown, Error, string | null>, 'isPending' | 'isSuccess' | 'isError' | 'variables' | 'mutate'>;
}) {
  const answered = useKeptLanguage(), kept = saved === null ? answered : null;
  const busy = save.isPending || save.isSuccess;
  return <MenuLanguage>
    <LanguageSelect label={text('label')} value={busy ? save.variables ?? null : saved} disabled={busy} hint={hint}
      kept={kept ? { language: kept, chosen: !busy } : undefined} fallback={fallback}
      // Over a kept choice, even the gym's default is a change: saving it drops that choice.
      onChange={language => { if (kept || language !== saved) save.mutate(language); }} />
    <LanguageSaveStatus pending={busy} failed={save.isError} />
  </MenuLanguage>;
}

const defaultClient = createAccountClient();
/** A staff user's own language for the admin, in the account menu: saved to their profile, then the admin reloads in it. */
export function StaffLanguageChoice({ userId, client = defaultClient, location }: {
  userId: string; client?: AccountClient; location?: PageLocation & Pick<Location, 'assign' | 'reload'> | undefined;
}) {
  const account = useQuery({ queryKey: accountKey(userId), queryFn: () => client.summary() });
  const save = useMutation({ mutationFn: (language: string | null) => client.changeLanguage(language), onSuccess: () => reloadInto(undefined, location) });
  // Only a login with staff roles here has an admin language; the summary leaves it out otherwise.
  if (account.data?.language === undefined) return null;
  return <OwnLanguageMenu saved={account.data.language} save={save} hint={text('adminHint')} />;
}
