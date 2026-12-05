// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
 * The flavour the command line asks for, or none for the product page's own set. Anything else is refused, so a mistyped
 * option never replaces the committed screenshots.
 * @param {string[]} args
 * @returns {string | undefined}
 */
export function captureFlavour(args) {
  if (args.length === 0) return undefined;
  const [option, id, ...rest] = args;
  if (option !== '--flavour' || rest.length > 0) throw new Error('Usage: node e2e/ux-pass/product.mjs [--flavour <id>]');
  const known = flavourIds();
  if (id === undefined || !known.includes(id)) throw new Error(`Unknown demo flavour "${id ?? ''}". Known flavours: ${known.join(', ')}`);
  return id;
}

if (import.meta.main) {
  try {
    // Empty without `--flavour`, so a value left in the shell never redirects a capture.
    const flavour = captureFlavour(process.argv.slice(2)) ?? '';
    if (process.env.CI) throw new Error('Product screenshots are captured by hand, never in CI');
    const child = spawn(process.execPath, ['e2e/run.mjs', '--config=ux-pass/product.config.ts'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: { ...process.env, DEMO_CAPTURE: '1', CAPTURE_CLOCK_INSTANT: captureClockInstant(new Date()), CAPTURE_FLAVOUR: flavour },
      stdio: 'inherit', windowsHide: true,
    });
    child.on('error', error => { console.error(error); process.exitCode = 1; });
    child.on('exit', code => { process.exitCode = code ?? 1; });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
