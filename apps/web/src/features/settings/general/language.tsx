// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { countries, languagePacks } from '@plaingym/shared';
import type { GymSettings } from '@plaingym/shared/contracts';
import { bootstrapKey } from '../../../app/context.js';
import { CountrySearch } from '../../../components/country-search.js';
import { FormMessage } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { HelpTip } from '../../../components/ui/help-tip.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { CheckboxField, Select } from '../../../components/ui/select.js';
import { api, type paths } from '../../../lib/api.js';
/** A listed pack's tag, as the generated client types the request's `language`. */
type PackTag = NonNullable<paths['/api/settings/language']['patch']['requestBody']>['content']['application/json']['language'];
import { countryDefaults } from '../../../lib/countries.js';
import { t } from '../../../lib/i18n.js';
import { reloadPage } from '../../../lib/reload.js';
import { LanguageOptions } from '../../account/language.js';
import { SaveTimeoutError, useGymSettings } from '../gym-settings.js';
import { useSectionHash } from '../section-hash.js';

/** The panel's own link target, inside the general settings section: `/admin/settings#` and this. */
const anchor = 'language-and-region';
const say = (key: string, values?: Record<string, string>) => t('settings/language:' + key, values);
const common = (key: string) => t('settings/settings:' + key);
/** The repository's guide to fixing and adding translations. */
export const translationGuideUrl = 'https://github.com/plaingym/plaingym/blob/main/locales/README.md';
/** The server's refusal of a currency change once billing records exist, which names the `currency` field in its details; every other conflict is about the revision. */
const refusedCurrency = (body: unknown) => {
  const fields = (body as { error?: { details?: { fields?: unknown } } } | undefined)?.error?.details?.fields;
  return Array.isArray(fields) && fields.includes('currency');
};

/**
 * Settings → General → Language and region: the gym's country (which fills its language and currency, each changeable
 * before saving), its language, its billing currency (refused once billing records exist) and whether visitors and
 * members may choose their own language. All four save together at the gym's revision; a language or country change
 * reloads the page so it shows the new language and formats. A gym without a country can save the rest without choosing
 * one. A stored language that no pack has stays shown, and the panel asks for another before it saves.
 */
export function LanguageRegionForm() {
  const gym = useGymSettings();
  // The fields start over after their own save or a reload; the message outlives them.
  const [saves, setSaves] = useState(0), [message, setMessage] = useState('');
  const shown = useMemo(() => message ? { kind: message === common('saved') ? 'status' as const : 'alert' as const, text: message } : null, [message]);
  // The panel appears only once the settings are read, so a link to it is followed then.
  useSectionHash(anchor, !!gym.settings);
  if (!gym.settings) return null;
  return <LanguageRegionFields key={gym.epoch + '-' + saves} settings={gym.settings} message={<FormMessage message={shown} />} setMessage={setMessage}
    onSaved={() => setSaves((count) => count + 1)} />;
}

function LanguageRegionFields({ settings, message, setMessage, onSaved }: {
  settings: GymSettings; message: ReactNode; setMessage(message: string): void; onSaved(): void;
}) {
  const cache = useQueryClient(), gym = useGymSettings(), id = useId();
  const [region, setRegion] = useState(settings.region ?? '');
  const [language, setLanguage] = useState(settings.language ?? 'en');
  const [currency, setCurrency] = useState(settings.currency);
  const [proposedUsd, setProposedUsd] = useState(false);
  const [busy, setBusy] = useState(false);
  const choose = (code: string) => {
    setRegion(code);
    if (!code) return;
    const defaults = countryDefaults(code);
    setLanguage(defaults.language); setCurrency(defaults.currency); setProposedUsd(defaults.proposedUsd);
  };
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A gym that has a country keeps one; one without saves the rest as it is.
    if (!region && settings.region) return;
    // The server takes only a shipped pack's tag, and saving never swaps a stored language for another by itself.
    if (!languagePacks.some((pack) => pack.tag === language)) { setMessage(say('unlisted', { language })); return; }
    const form = new FormData(event.currentTarget), wanted = currency.trim().toUpperCase();
    setBusy(true); setMessage('');
    try {
      const result = await gym.save((revision, signal) => api.PATCH('/api/settings/language', { signal, body: {
        revision, language: language as PackTag, region: region || null, currency: wanted, languageSwitcher: form.has('languageSwitcher') } }));
      if (result.status === 409 && !result.moved && refusedCurrency(result.error)) { setMessage(say('currencyLocked')); return; }
      if (result.status >= 300) { setMessage(common(result.status === 409 ? (result.moved ? 'conflict' : 'conflictKept') : 'error')); return; }
      // The page loads one language and its formats: a new language or country shows once it starts again.
      if (result.settings.language !== settings.language || result.settings.region !== settings.region) { reloadPage(); return; }
      setMessage(common('saved')); onSaved();
      // Screens read the gym's currency from the cached shell summary; refetch it now, not after its stale time.
      void cache.invalidateQueries({ queryKey: bootstrapKey });
    } catch (error) { setMessage(common(error instanceof SaveTimeoutError ? 'timeout' : 'error')); }
    finally { setBusy(false); }
  }
  return <form id={anchor} tabIndex={-1} onSubmit={(event) => void save(event)} aria-labelledby={id + '-title'}
    className="scroll-mt-2 space-y-4 border-t border-border pt-6 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
    <h3 id={id + '-title'} className="text-base font-semibold">{say('title')}</h3>
    <p className="text-sm text-muted-foreground">{say('help')}</p>
    {message}
    <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
      <div className="min-w-0 sm:col-span-2"><CountrySearch label={say('country')} value={region} onChange={choose} required={!!settings.region} disabled={busy} /></div>
      <div className="grid min-w-0 gap-2">
        <div className="flex items-center gap-1">
          <Label htmlFor={id + '-language'}>{say('language')}</Label>
          <HelpTip label={say('language')}>
            <p>{say('languageHelp')}</p>
            <p>{say('machineTranslated')}{' '}
              <a className="inline-flex min-h-11 items-center underline underline-offset-4" href={translationGuideUrl} target="_blank" rel="noreferrer">{say('guide')}</a></p>
          </HelpTip>
        </div>
        <Select id={id + '-language'} value={language} onChange={(event) => setLanguage(event.target.value)}>
          <LanguageOptions stored={settings.language} />
        </Select>
      </div>
      <div className="grid min-w-0 gap-2">
        <Label htmlFor={id + '-currency'}>{say('currency')}</Label>
        <Input id={id + '-currency'} required pattern="[A-Za-z]{3}" maxLength={3} autoCapitalize="characters" value={currency}
          aria-describedby={id + '-currency-help'} onChange={(event) => { setCurrency(event.target.value); setProposedUsd(false); }} />
      </div>
      <p id={id + '-currency-help'} className="text-sm text-muted-foreground sm:col-span-2">
        {proposedUsd && region ? say('proposedUsd', { currency: countries[region]?.currency ?? '' }) + ' ' : ''}{say('currencyHelp')}</p>
      <CheckboxField className="sm:col-span-2" name="languageSwitcher" defaultChecked={settings.languageSwitcher ?? true} label={say('switcher')} />
      <div className="sm:col-span-2"><Button type="submit" className="w-full sm:w-auto" disabled={gym.failed}>{common('save')}</Button></div>
    </fieldset>
  </form>;
}
