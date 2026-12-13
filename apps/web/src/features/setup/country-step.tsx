// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useState, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { countries, languagePacks } from '@plaingym/shared';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { Select } from '../../components/ui/select.js';
import { CountrySearch } from '../../components/country-search.js';
import { countryDefaults, countryName } from '../../lib/countries.js';
import { pageLanguage, t } from '../../lib/i18n.js';
import type { CountryChoice, SetupChoice } from '../../lib/setup-choice.js';
import { SetupActions } from './actions.js';
import { holdInvalid } from './field.js';

const say = (key: string, values?: Record<string, string>) => t('setup/country:' + key, values);

/**
 * The country, language and currency screen, after choosing a fresh start and before any gym exists: the owner finds
 * the gym's country, which fills its language and currency; each can be changed before continuing. The choice stays in
 * the browser until the gym details save it.
 */
export function CountryStep({ initial, onChoose, onBack }: { initial: SetupChoice | null; onChoose(choice: SetupChoice): void; onBack?: (() => void) | undefined }) {
  const id = useId();
  const [region, setRegion] = useState(initial?.region ?? '');
  const [language, setLanguage] = useState(initial?.language ?? pageLanguage());
  const [currency, setCurrency] = useState(initial?.currency ?? 'USD');
  const [proposedUsd, setProposedUsd] = useState(false);
  // Set once a Continue was held: each field then says what's wrong under itself until it is put right.
  const [held, setHeld] = useState(false);
  const badCurrency = !/^[A-Za-z]{3}$/.test(currency);
  const currencyError = held && badCurrency ? t(currency ? 'setup/setup:check.currency' : 'setup/setup:check.required') : null;
  // A language chosen on the start screen (kept with no country yet) stays; otherwise the country fills it.
  const chosenAtStart = initial !== null && !initial.region;
  const choose = (code: string) => {
    setRegion(code);
    if (!code) return;
    const defaults = countryDefaults(code);
    if (!chosenAtStart) setLanguage(defaults.language);
    setCurrency(defaults.currency); setProposedUsd(defaults.proposedUsd);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    flushSync(() => setHeld(true));
    if (holdInvalid(form)) return;
    if (region) onChoose({ region, language, currency: currency.trim().toUpperCase() });
  };
  return <form noValidate className="space-y-4" onSubmit={submit}>
    <p>{say('intro')}</p>
    <CountrySearch label={say('country')} value={region} onChange={choose} required error={held && !region ? say('pick') : null} />
    <div className="grid min-w-0 gap-2">
      <Label htmlFor={id + '-language'}>{say('language')}</Label>
      <Select id={id + '-language'} value={language} onChange={(event) => setLanguage(event.target.value)}>
        {languagePacks.map((pack) => <option key={pack.tag} value={pack.tag} lang={pack.tag}>{pack.name}</option>)}
      </Select>
    </div>
    <div className="grid min-w-0 gap-2">
      <Label htmlFor={id + '-currency'}>{say('currency')}</Label>
      <Input id={id + '-currency'} className="sm:w-48" required pattern="[A-Za-z]{3}" maxLength={3} autoCapitalize="characters" value={currency}
        aria-invalid={currencyError ? true : undefined} aria-describedby={(currencyError ? id + '-currency-error ' : '') + id + '-currency-help'}
        onChange={(event) => { setCurrency(event.target.value); setProposedUsd(false); }} />
      {currencyError && <p id={id + '-currency-error'} className="text-sm font-medium text-destructive">{currencyError}</p>}
      <p id={id + '-currency-help'} className="text-sm text-muted-foreground">
        {proposedUsd && region ? say('proposedUsd', { currency: countries[region]?.currency ?? '' }) + ' ' : ''}{say('currencyHelp')}</p>
    </div>
    <SetupActions><Button type="submit">{say('continue')}</Button>
      {onBack && <Button type="button" variant="outline" onClick={onBack}>{t('setup/setup:back')}</Button>}</SetupActions>
  </form>;
}

/** The choice in one line ("Brazil · Português (Brasil) · BRL"), for the steps that follow it. */
export function choiceSummary(choice: CountryChoice): string {
  const language = languagePacks.find((pack) => pack.tag === choice.language)?.name ?? choice.language;
  return say('summary', { country: countryName(choice.region, pageLanguage()), language, currency: choice.currency });
}
