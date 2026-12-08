// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildInfo } from '../../scripts/release/version.mjs';
import { attributeValue, readsUs } from './product-fields.ts';
import { productOverlay } from './product-stack.mjs';
import { captureBuildIdentity, captureClockInstant, captureOptions, flavourIds, maintainedLanguages } from './product.mjs';

test('the capture builds its image as the plain release version, with the checkout\'s commit as its revision', () => {
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const identity = captureBuildIdentity();
  // What the image build reads from that environment: no commit suffix, and nothing marking local changes.
  assert.deepEqual(buildInfo(undefined, identity), { version, commit: identity.APP_BUILD_REVISION });
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.match(identity.APP_BUILD_REVISION, /^[a-f0-9]{40}$/);
});

test('the flavours are the seed folder\'s flavour files', () => {
  const ids = flavourIds();
  for (const id of ['bjj', 'judo']) assert.ok(ids.includes(id), id);
  for (const id of ['index', 'types', 'flavours.gen']) assert.ok(!ids.includes(id), id);
  assert.ok(ids.every(id => !id.includes('.')));
  // A file that exports no flavour is no flavour: the list would offer an id the demo refuses once the image is built.
  const folder = new URL('../../apps/server/src/demo/seed/flavours/', import.meta.url);
  for (const id of ids) assert.match(readFileSync(new URL(`${id}.ts`, folder), 'utf8'), /^export const flavour\b/m, id);
});

test('the maintained languages are the packs the list marks, English first', () => {
  const { languages } = JSON.parse(readFileSync(new URL('../../locales/languages.json', import.meta.url), 'utf8'));
  const maintained = maintainedLanguages();
  assert.deepEqual(maintained, languages.filter(language => language.maintained).map(language => language.tag));
  assert.equal(maintained[0], 'en');
  assert.ok(maintained.includes('pt-BR'));
});

test('without an argument the capture pictures every maintained language, with no flavour', () => {
  assert.deepEqual(captureOptions([]), { flavour: undefined, languages: maintainedLanguages() });
});

test('the capture takes one known flavour and one maintained language, in either order', () => {
  assert.deepEqual(captureOptions(['--flavour', 'judo']), { flavour: 'judo', languages: maintainedLanguages() });
  assert.deepEqual(captureOptions(['--language', 'pt-BR']), { flavour: undefined, languages: ['pt-BR'] });
  assert.deepEqual(captureOptions(['--language', 'en']), { flavour: undefined, languages: ['en'] });
  for (const args of [['--flavour', 'judo', '--language', 'pt-BR'], ['--language', 'pt-BR', '--flavour', 'judo']]) {
    assert.deepEqual(captureOptions(args), { flavour: 'judo', languages: ['pt-BR'] }, args.join(' '));
  }
});

test('an unknown or missing flavour is refused with the list', () => {
  const list = `Known flavours: ${flavourIds().join(', ')}`;
  for (const args of [['--flavour', 'nope'], ['--flavour', '../judo'], ['--flavour']]) {
    assert.throws(() => captureOptions(args), error => error.message.includes(list), args.join(' '));
  }
});

test('an unknown or missing language is refused with the list', () => {
  const list = `Known languages: ${maintainedLanguages().join(', ')}`;
  for (const args of [['--language', 'fr'], ['--language', 'pt-br'], ['--language', '../en'], ['--language'], ['--flavour', 'judo', '--language', 'xx']]) {
    assert.throws(() => captureOptions(args), error => error.message.includes(list), args.join(' '));
  }
});

test('any other argument is refused', () => {
  for (const args of [['--flavor', 'judo'], ['judo'], ['--flavour', 'judo', 'karate'], ['--lang', 'pt-BR'],
    ['--language', 'en', '--language', 'pt-BR'], ['--flavour', 'judo', '--flavour', 'judo']]) {
    assert.throws(() => captureOptions(args), /Usage:/, args.join(' '));
  }
});

for (const [option, refusal] of [['--flavour', /Unknown demo flavour "nope"\. Known flavours: bjj, /], ['--language', /Unknown language "nope"\. Known languages: en, /]]) {
  test(`the command exits with the list for an unknown ${option.slice(2)}`, () => {
    // CI stays set, so a value wrongly accepted here is refused as a CI capture and never starts a build.
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./product.mjs', import.meta.url)), option, 'nope'],
      { env: { ...process.env, CI: 'true' }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, refusal);
    // Refused for the value itself: the check comes before anything, the CI refusal included.
    assert.doesNotMatch(result.stderr, /never in CI/);
  });
}

for (const [now, instant] of [
  ['2026-11-25T08:00:00Z', '2026-11-23T12:00:00.000Z'], // Wednesday
  ['2026-11-23T10:00:00Z', '2026-11-16T12:00:00.000Z'], // Monday before noon
  ['2026-11-23T12:00:00Z', '2026-11-23T12:00:00.000Z'], // Monday noon exactly
  ['2026-11-29T23:59:59Z', '2026-11-23T12:00:00.000Z'], // Sunday
  ['2027-01-01T00:00:00Z', '2026-12-28T12:00:00.000Z'], // across a year
]) {
  test(`the capture clock for ${now} is ${instant}`, () => {
    assert.equal(captureClockInstant(new Date(now)), instant);
  });
}

/** Runs the container's clock shim in its own process, since it replaces the global `Date`. */
function shim(instant) {
  const env = { ...process.env };
  delete env.CAPTURE_CLOCK_INSTANT;
  if (instant !== undefined) env.CAPTURE_CLOCK_INSTANT = instant;
  return spawnSync(process.execPath, ['--import', new URL('./product-clock.mjs', import.meta.url).href,
    '--print', 'JSON.stringify([new Date().toISOString(), Date.now()])'], { env, encoding: 'utf8' });
}

test('the clock shim freezes Date at the instant', () => {
  const result = shim('2026-11-23T12:00:00.000Z');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['2026-11-23T12:00:00.000Z', Date.parse('2026-11-23T12:00:00.000Z')]);
});

/**
 * Runs `productOverlay` as a capture by hand would, writing into a temporary directory so a live
 * capture's file is left alone, then restores the environment.
 */
async function withOverlayEnv(instant, run) {
  const saved = { CI: process.env.CI, CAPTURE_CLOCK_INSTANT: process.env.CAPTURE_CLOCK_INSTANT,
    CAPTURE_FLAVOUR: process.env.CAPTURE_FLAVOUR };
  const set = (name, value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  set('CI', undefined);
  set('CAPTURE_CLOCK_INSTANT', instant);
  set('CAPTURE_FLAVOUR', undefined);
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), 'product-overlay-'));
    await run(join(dir, 'product-compose.json'));
  } finally {
    for (const [name, value] of Object.entries(saved)) set(name, value);
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

for (const instant of [undefined, 'not-a-date']) {
  test(`the overlay refuses ${instant ?? 'a missing instant'} and writes no file`, async () => {
    await withOverlayEnv(instant, async path => {
      await assert.rejects(productOverlay(path), /CAPTURE_CLOCK_INSTANT must be an ISO instant/);
      assert.equal(existsSync(path), false);
    });
  });
}

test('the overlay writes its file for an ISO instant', async () => {
  await withOverlayEnv('2026-11-23T12:00:00.000Z', async path => {
    assert.equal(await productOverlay(path), path);
    assert.equal(existsSync(path), true);
  });
});

for (const flavour of [undefined, '', 'judo']) {
  test(`the overlay's demo runs ${flavour || 'bjj and judo'} for ${JSON.stringify(flavour) ?? 'no flavour'}`, async () => {
    await withOverlayEnv('2026-11-23T12:00:00.000Z', async path => {
      if (flavour !== undefined) process.env.CAPTURE_FLAVOUR = flavour;
      await productOverlay(path);
      const { environment } = JSON.parse(await readFile(path, 'utf8')).services.demo;
      assert.equal(environment.DEMO_FLAVOURS, flavour || 'bjj,judo');
    });
  });
}

test('a date or time field passes when it shows its value the US way', () => {
  for (const [type, value, shown] of [
    ['date', '1988-08-31', '08/31/1988'], ['date', '1988-05-08', '05/08/1988'], ['date', '', 'mm/dd/yyyy'],
    ['month', '2025-12', 'December 2025'], ['month', '', '--------- ----'],
    ['time', '17:05', '05:05 PM'], ['time', '00:30', '12:30 AM'], ['time', '12:00', '12:00 PM'], ['time', '09:15:07', '09:15:07 AM'],
    ['time', '09:15', '09:15:00 AM'], ['time', '', '--:-- --'],
    // As Chromium joins the parts, and with a comma before the time.
    ['datetime-local', '1988-08-31T17:05', '08/31/198805:05PM'], ['datetime-local', '1988-08-31T17:05', '08/31/1988, 05:05 PM'],
    ['datetime-local', '', 'mm/dd/yyyy--:----'],
    // Left-to-right and right-to-left marks, which nobody sees.
    ['date', '1988-08-31', String.fromCodePoint(0x200e) + '08/' + String.fromCodePoint(0x200f) + '31/1988'],
  ]) assert.equal(readsUs(type, value, shown), true, `${type} ${value}: ${shown}`);
});

test('a day-first date, a 24-hour time and an ISO date are refused', () => {
  for (const [type, value, shown] of [
    ['date', '1988-08-31', '31/08/1988'], ['date', '1988-05-08', '08/05/1988'], ['date', '1988-08-31', '1988-08-31'],
    ['date', '', 'dd/mm/yyyy'], ['date', '', 'yyyy-mm-dd'], ['month', '2025-12', 'December, 2025'],
    ['time', '17:05', '17:05'], ['time', '09:15', '09:15'], ['time', '17:05', '05:05 AM'], ['time', '', '--:--'],
    ['datetime-local', '1988-08-31T17:05', '31/08/1988, 05:05 PM'], ['datetime-local', '1988-08-31T17:05', '08/31/1988, 17:05'],
    ['text', 'anything', 'anything'],
  ]) assert.equal(readsUs(type, value, shown), false, `${type} ${value}: ${shown}`);
});

test('an attribute is found by its name, never by a value spelled like it', () => {
  assert.equal(attributeValue(['name', 'type', 'type', 'date'], 'type'), 'date');
  assert.equal(attributeValue(['value', 'type', 'lang', 'en_US'], 'type'), '');
  assert.equal(attributeValue(undefined, 'type'), '');
});

for (const instant of [undefined, '', 'next Monday']) {
  test(`the clock shim refuses ${JSON.stringify(instant) ?? 'a missing instant'}`, () => {
    const result = shim(instant);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /CAPTURE_CLOCK_INSTANT must be an ISO instant/);
  });
}
