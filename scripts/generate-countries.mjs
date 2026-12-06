// SPDX-License-Identifier: AGPL-3.0-only
// Writes packages/shared/src/countries.ts from the pinned CLDR release (scripts/countries.mjs): each file's SHA-256 must
// match the pinned one. Run by hand to move to a new CLDR release: change the version and hashes, run
// `node scripts/generate-countries.mjs`, update the table's entry in scripts/compliance/assets.json (version, SHA-256 and
// notice file) and run `pnpm compliance --write`, then commit the table with them.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { cldrRelease, cldrUrl, countriesSource, countryTable } from './countries.mjs';

/** @param {string} url @param {string} sha256 */
async function download(url, sha256) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) throw new Error(`${url}: SHA-256 ${actual}, expected ${sha256}`);
  return bytes.toString('utf8');
}

const [territoryInfo, currencyData, notice] = await Promise.all([
  download(cldrUrl('territoryInfo'), cldrRelease.files.territoryInfo),
  download(cldrUrl('currencyData'), cldrRelease.files.currencyData),
  download(`https://raw.githubusercontent.com/unicode-org/cldr-json/${cldrRelease.version}/LICENSE`, cldrRelease.files.license),
]);
const target = new URL('../packages/shared/src/countries.ts', import.meta.url);
await writeFile(target, countriesSource(countryTable(JSON.parse(territoryInfo), JSON.parse(currencyData)), notice));
console.log(`Wrote packages/shared/src/countries.ts from CLDR ${cldrRelease.version}.`);
