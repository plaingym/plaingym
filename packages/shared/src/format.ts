// SPDX-License-Identifier: AGPL-3.0-only
// Display formats take the formatting locale (`formattingLocale` in languages.ts); `en`, the default, formats as the
// app always has for a gym with no country. Money is in money.ts (`formatMinorUnits`).

const counts = new Map<string, Intl.NumberFormat>();
/** A count for display in `locale`: 1,234 in `en`, 1.234 in `pt-BR`. Pick a plural form from the number, not this text. */
export function formatCount(value: number, locale = 'en'): string {
  let format = counts.get(locale);
  if (!format) {
    if (counts.size >= 32) counts.delete(counts.keys().next().value!);
    counts.set(locale, format = new Intl.NumberFormat(locale));
  }
  return format.format(value);
}
