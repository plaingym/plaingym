// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { git, releasePattern } from '../../scripts/release/version.mjs';

/**
 * The build identity a capture gives its image: the plain release version, so the pictured footers name no commit and a
 * new commit alone doesn't change them. A build from a checkout would otherwise name its own commit.
 * @returns {{ APP_BUILD_VERSION: string, APP_BUILD_REVISION: string }}
 */
export function captureBuildIdentity() {
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  if (!releasePattern.test(version)) throw new Error('package.json must contain a plain semantic version');
  return { APP_BUILD_VERSION: version, APP_BUILD_REVISION: git(['rev-parse', 'HEAD']) };
}

/**
 * The most recent Monday 12:00 UTC at or before `now`: the capture's frozen clock, so the sample week
 * looks the same on every refresh and is never more than a week old.
 * @param {Date} now
 * @returns {string}
 */
export function captureClockInstant(now) {
  const daysSinceMonday = (now.getUTCDay() + 6) % 7;
  const instant = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysSinceMonday, 12));
  if (instant > now) instant.setUTCDate(instant.getUTCDate() - 7);
  return instant.toISOString();
}

/** The demo flavours' ids: one file each in the seed's folder, as `pnpm generate` lists them. */
export function flavourIds() {
  return readdirSync(new URL('../../apps/server/src/demo/seed/flavours/', import.meta.url))
    .map(file => /^([a-z0-9]+(?:-[a-z0-9]+)*)\.ts$/.exec(file)?.[1])
    .filter(id => id !== undefined && id !== 'index' && id !== 'types').sort();
}

/**
 * The language packs `locales/languages.json` marks maintained, in its order (English first): the languages a capture
 * pictures.
 * @returns {string[]}
 */
export function maintainedLanguages() {
  const { languages } = JSON.parse(readFileSync(new URL('../../locales/languages.json', import.meta.url), 'utf8'));
  return languages.filter(language => language.maintained).map(language => language.tag);
}

/**
 * What the command line asks for: a demo flavour (none for the product page's own sets) and the languages to picture,
 * which are every maintained pack unless `--language` names one. Anything else is refused, so a mistyped option never
 * replaces the committed screenshots.
 * @param {string[]} args
 * @returns {{ flavour: string | undefined, languages: string[] }}
 */
export function captureOptions(args) {
  const given = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    if ((option !== '--flavour' && option !== '--language') || given.has(option))
      throw new Error('Usage: node e2e/ux-pass/product.mjs [--flavour <id>] [--language <tag>]');
    given.set(option, args[index + 1] ?? '');
  }
  const named = (option, what, plural, known) => {
    const value = given.get(option);
    if (value !== undefined && !known.includes(value)) throw new Error(`Unknown ${what} "${value}". Known ${plural}: ${known.join(', ')}`);
    return value;
  };
  const flavour = named('--flavour', 'demo flavour', 'flavours', flavourIds());
  const maintained = maintainedLanguages();
  const language = named('--language', 'language', 'languages', maintained);
  return { flavour, languages: language === undefined ? maintained : [language] };
}

if (import.meta.main) {
  try {
    const { flavour, languages } = captureOptions(process.argv.slice(2));
    if (process.env.CI) throw new Error('Product screenshots are captured by hand, never in CI');
    const child = spawn(process.execPath, ['e2e/run.mjs', '--config=ux-pass/product.config.ts'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      // The flavour is set even when empty, so a value left in the shell never redirects a capture.
      env: { ...process.env, ...captureBuildIdentity(), DEMO_CAPTURE: '1', CAPTURE_CLOCK_INSTANT: captureClockInstant(new Date()),
        CAPTURE_FLAVOUR: flavour ?? '', CAPTURE_LANGUAGES: languages.join(',') },
      stdio: 'inherit', windowsHide: true,
    });
    child.on('error', error => { console.error(error); process.exitCode = 1; });
    child.on('exit', code => { process.exitCode = code ?? 1; });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
