// SPDX-License-Identifier: AGPL-3.0-only
import { useMemo, useState } from 'react';
import { countryEntries, searchCountries } from '../lib/countries.js';
import { pageLanguage, t } from '../lib/i18n.js';
import { Autocomplete } from './ui/autocomplete.js';

/**
 * Finds a country by its name in the screen's language, its English name, its own name ("Brasil") or its code, as an
 * accessible combobox (arrow keys, Enter, Escape; options announced). `value` is the chosen code, '' for none; typing
 * clears the choice until an option is picked.
 */
export function CountrySearch({ label, value, onChange, required = false, disabled = false, error = null }: {
  label: string; value: string; onChange(region: string): void; required?: boolean; disabled?: boolean;
  /** What's wrong with the choice, shown under the field. */
  error?: string | null;
}) {
  const language = pageLanguage();
  const entryOf = (code: string) => countryEntries(language).find((entry) => entry.code === code);
  const [query, setQuery] = useState(() => (value && entryOf(value)?.label) || '');
  const options = useMemo(() => {
    const found = searchCountries(query, language);
    // A chosen country shows its label in the box, which may match no name on its own ("Brazil (Brasil)").
    const chosen = value ? countryEntries(language).find((entry) => entry.code === value) : undefined;
    const shown = chosen && chosen.label === query && !found.some((entry) => entry.code === value) ? [chosen, ...found] : found;
    return shown.map((entry) => ({ id: entry.code, label: entry.label }));
  }, [query, language, value]);
  // A name typed without picking its country is no choice: it holds the form back even where the country is optional.
  return <Autocomplete label={label} value={value} query={query} options={options} required={required || (!value && query.trim() !== '')} disabled={disabled}
    onQueryChange={setQuery} onChange={onChange} error={error} selectMessage={t('settings/language:selectCountry')}
    emptyLabel={query.trim() ? t('settings/language:noCountry') : t('settings/language:typeCountry')} />;
}
