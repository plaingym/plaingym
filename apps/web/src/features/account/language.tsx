// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { englishLanguage, languagePacks } from '@plaingym/shared';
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
 * The language choices: the gym's default, naming its language (null, so the person follows the gym if it changes), then
 * each shipped pack in its own name. A visitor's switcher leaves the gym's default out: a visitor has nothing saved to clear.
 */
export function LanguageSelect({ label, value, onChange, disabled = false, hint, gymDefault = true }: {
  label: string; value: string | null; onChange(language: string | null): void; disabled?: boolean; hint?: ReactNode; gymDefault?: boolean;
}) {
  const id = useId(), hintId = useId(), { gymLanguage } = useGymLanguage();
  return <div className="min-w-0 space-y-2">
    <Label htmlFor={id}>{label}</Label>
    <Select id={id} value={value ?? ''} disabled={disabled} aria-describedby={hint ? hintId : undefined}
      onChange={event => onChange(event.target.value || null)}>
      {gymDefault && <option value="">{text('gymDefault', { language: languageName(gymLanguage) })}</option>}
      {languagePacks.map(pack => <option key={pack.tag} value={pack.tag} lang={pack.tag}>{pack.name}</option>)}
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
 * A visitor's switcher (signed out, or a login with no member of its own): the page reloads in the chosen language, which
 * the server keeps in the browser's `lang` cookie. Hidden while the gym has the switcher off.
 */
export function VisitorLanguageChoice({ location }: { location?: PageLocation & Pick<Location, 'assign' | 'reload'> | undefined }) {
  const { switcher } = useGymLanguage(), [leaving, setLeaving] = useState(false);
  if (!switcher) return null;
  return <LanguageSelect label={text('label')} value={pageLanguage()} gymDefault={false} disabled={leaving}
    onChange={language => { if (!language || language === pageLanguage()) return; setLeaving(true); reloadInto(language, location); }} />;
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
  const busy = save.isPending || save.isSuccess;
  return <MenuLanguage>
    <LanguageSelect label={text('label')} value={busy ? save.variables ?? null : account.data.language} disabled={busy}
      hint={text('adminHint')} onChange={language => { if (language !== account.data?.language) save.mutate(language); }} />
    <LanguageSaveStatus pending={busy} failed={save.isError} />
  </MenuLanguage>;
}
