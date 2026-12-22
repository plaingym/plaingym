// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { contentPackSchema } from '@plaingym/shared';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setLogSink } from '../../core/log.js';
import { loadContentPacks, packText } from './packs.loader.js';

const directories: string[] = [];
async function catalog(files: Record<string, unknown>) {
  const directory = await mkdtemp(join(tmpdir(), 'plaingym-packs-'));
  directories.push(directory);
  for (const [name, value] of Object.entries(files)) await writeFile(join(directory, name), JSON.stringify(value));
  return directory;
}
const definition = { version: 1, id: 'example', name: 'Example', rankSystems: [], programs: [], classTags: [] };
const preset = { id: 'rounds', name: 'Rounds', rounds: 5, roundSeconds: 300, restSeconds: 60, prepSeconds: 10, warningSeconds: 30 };
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('content pack disk loader', () => {
  it('uses the bundled catalog when PACKS_DIR is empty', async () => {
    vi.stubEnv('PACKS_DIR', '');
    expect((await loadContentPacks()).map(pack => pack.id).sort()).toEqual(['bjj', 'functional-fitness', 'judo', 'karate', 'muay-thai', 'taekwondo']);
  });
  it('loads shipped packs from the pnpm dev server directory without a PACKS_DIR override', async () => {
    const env = { ...process.env };
    delete env.PACKS_DIR;
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', import.meta.resolve('tsx'), '--input-type=module', '--eval',
      `const { loadContentPacks } = await import(${JSON.stringify(new URL('./packs.loader.ts', import.meta.url).href)}); process.stdout.write(JSON.stringify((await loadContentPacks()).map(pack => pack.id)));`,
    ], { cwd: fileURLToPath(new URL('../../../', import.meta.url)), env, windowsHide: true });
    expect(JSON.parse(stdout).sort()).toEqual(['bjj', 'functional-fitness', 'judo', 'karate', 'muay-thai', 'taekwondo']);
  });
  it('honors PACKS_DIR and lets an explicit directory take precedence', async () => {
    vi.stubEnv('PACKS_DIR', await catalog({ 'env.json': { ...definition, id: 'configured' } }));
    expect((await loadContentPacks()).map((pack) => pack.id)).toEqual(['configured']);
    expect((await loadContentPacks(await catalog({ 'explicit.json': definition }))).map((pack) => pack.id)).toEqual(['example']);
    vi.stubEnv('PACKS_DIR', join(await catalog({}), 'missing'));
    await expect(loadContentPacks()).rejects.toThrow();
  });
  it('loads JSON definitions in filename order and ignores other files and directories', async () => {
    const directory = await catalog({ 'z.json': definition, 'a.json': { ...definition, id: 'first' }, 'README.md': { ignored: true } });
    await mkdir(join(directory, 'directory.json'));
    expect((await loadContentPacks(directory)).map((pack) => pack.id)).toEqual(['first', 'example']);
  });
  it.each([
    { ...definition, version: 2 },
    { ...definition, programs: [{ id: 'a', name: 'A', rankSystemId: 'missing' }] },
    { ...definition, rankSystems: [{ id: 'a', name: 'A', ranks: [{ id: 'a', name: 'A', color: 'red' }] }] },
    { ...definition, classTags: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }] },
    { ...definition, unknown: 'field' },
  ])('rejects unknown versions, references, colors, duplicate IDs and fields: %j', async (invalid) => {
    await expect(loadContentPacks(await catalog({ 'invalid.json': invalid }))).rejects.toThrow();
  });
  it('ships timer presets with every pack, as name, rounds, round, rest, get-ready and warning', async () => {
    vi.stubEnv('PACKS_DIR', '');
    const shipped = Object.fromEntries((await loadContentPacks()).map((pack) => [pack.id,
      pack.timerPresets?.map((p) => [p.name, p.rounds, p.roundSeconds, p.restSeconds, p.prepSeconds, p.warningSeconds])]));
    expect(shipped).toEqual({
      bjj: [['Rolling rounds', 5, 300, 60, 10, 30]],
      judo: [['Randori', 4, 240, 60, 10, 30]],
      karate: [['Kumite', 3, 120, 30, 10, 15]],
      'muay-thai': [['Rounds', 5, 180, 120, 10, 10]],
      'functional-fitness': [['Tabata', 8, 20, 10, 10, 0], ['EMOM', 10, 60, 0, 10, 10], ['AMRAP 20', 1, 1200, 0, 10, 60]],
      taekwondo: [['Sparring', 3, 120, 60, 10, 10]],
    });
  });
  it('ships each martial arts pack with an adult and a kids program, and Fundamentals and All Levels as class tags', async () => {
    vi.stubEnv('PACKS_DIR', '');
    const packs = new Map((await loadContentPacks()).map((pack) => [pack.id, pack]));
    const shipped = {
      bjj: [['BJJ', 'bjj-adult'], ['Kids BJJ', 'bjj-youth']],
      judo: [['Judo', 'judo-canada'], ['Kids Judo', 'judo-canada-junior']],
      karate: [['Karate', 'karate-north-american'], ['Kids Karate', 'karate-youth']],
      'muay-thai': [['Muay Thai', undefined], ['Kids Muay Thai', undefined]],
      taekwondo: [['Taekwondo', 'taekwondo-kukkiwon'], ['Kids Taekwondo', 'taekwondo-kukkiwon-junior']],
    } as const;
    for (const [id, expected] of Object.entries(shipped)) {
      const pack = packs.get(id)!;
      expect(pack.programs.map((program) => [program.name, program.rankSystemId]), id).toEqual(expected);
      expect(pack.classTags.map((tag) => tag.name), id).toEqual(expect.arrayContaining(['Fundamentals', 'All Levels']));
      // Each belt system belongs to one program, so the adult and the kids program never share belts.
      for (const system of pack.rankSystems) expect(pack.programs.filter((program) => program.rankSystemId === system.id), system.id).toHaveLength(1);
    }
    expect(packs.get('muay-thai')!.rankSystems).toEqual([]);
    // Class levels are tags, not programs; the functional fitness pack stays as it was.
    expect(packs.get('functional-fitness')!.classTags.map((tag) => tag.name)).not.toContain('All Levels');
  });
  it('loads a pack with presets at the timer bounds, and one without presets as before', async () => {
    const edges = [{ ...preset, id: 'longest', rounds: 50, roundSeconds: 3600, restSeconds: 600, prepSeconds: 60, warningSeconds: 60 },
      { ...preset, id: 'shortest', rounds: 1, roundSeconds: 10, restSeconds: 0, prepSeconds: 0, warningSeconds: 0 }];
    const [plain, timed] = await loadContentPacks(await catalog({ 'a.json': definition, 'b.json': { ...definition, id: 'timed', timerPresets: edges } }));
    expect(plain).not.toHaveProperty('timerPresets');
    expect(timed!.timerPresets).toEqual(edges);
  });
  it.each([
    ['a 61-minute round', [{ ...preset, roundSeconds: 3660 }]],
    ['a repeated preset ID', [preset, { ...preset, name: 'Again' }]],
    ['too many rounds', [{ ...preset, rounds: 51 }]],
    ['a rest over ten minutes', [{ ...preset, restSeconds: 601 }]],
    ['a get-ready over a minute', [{ ...preset, prepSeconds: 61 }]],
    ['a warning as long as the round', [{ ...preset, roundSeconds: 30 }]],
    ['no name', [{ ...preset, name: '  ' }]],
    ['a malformed ID', [{ ...preset, id: 'Not an ID' }]],
    ['a missing setting', [{ id: 'rounds', name: 'Rounds', rounds: 5, roundSeconds: 300 }]],
    ['an unknown field', [{ ...preset, sound: 'bell' }]],
  ])('refuses a pack whose preset has %s', async (_case, timerPresets) => {
    await expect(loadContentPacks(await catalog({ 'invalid.json': { ...definition, timerPresets } }))).rejects.toThrow();
  });
  it('loads a pack with and without pt-BR text, and finds each language\'s name and summary', async () => {
    const translations = { 'pt-BR': { name: 'Exemplo', summary: 'Um exemplo.' } };
    const [plain, translated] = await loadContentPacks(await catalog({
      'a.json': definition, 'b.json': { ...definition, id: 'translated', summary: 'An example.', translations },
    }));
    expect(plain!.translations).toBeUndefined();
    expect(packText(plain!, 'pt-BR')).toEqual({ name: 'Example', summary: 'Example' });
    expect(packText(translated!, 'pt-BR')).toEqual({ name: 'Exemplo', summary: 'Um exemplo.' });
    expect(packText(translated!, 'en')).toEqual({ name: 'Example', summary: 'An example.' });
    expect(packText(translated!, 'constructor')).toEqual({ name: 'Example', summary: 'An example.' });
  });
  it.each([
    { 'pt-BR': { name: '', summary: 'Um exemplo.' } },
    { 'pt-BR': { name: 'Exemplo', summary: '  ' } },
    { 'pt-BR': { name: 'Exemplo' } },
    { 'pt-BR': { name: 'Exemplo', summary: 'Um exemplo.', extra: 'x' } },
  ])('refuses empty or missing text: %j', async (translations) => {
    await expect(loadContentPacks(await catalog({ 'invalid.json': { ...definition, translations } }))).rejects.toThrow();
  });
  it('skips a language tag that is not listed, with a warning naming the pack and tag, and loads the rest', async () => {
    const lines: string[] = [];
    const previous = setLogSink((line) => { lines.push(line); });
    try {
      const text = { name: 'Exemplo', summary: 'Um exemplo.' };
      const [pack] = await loadContentPacks(await catalog({
        'a.json': { ...definition, translations: { 'pt-BR': text, 'xx-YY': text, 'pt-br': text, en: text } },
      }));
      expect(pack!.translations).toEqual({ 'pt-BR': text });
      const warnings = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(warnings.map((w) => [w.level, w.event, w.pack, w.language])).toEqual(
        ['xx-YY', 'pt-br', 'en'].map((tag) => ['warn', 'packs.language_unlisted', 'example', tag]));
    } finally { setLogSink(previous); }
  });
  it('warns once per pack and tag however many times the packs load', async () => {
    const lines: string[] = [];
    const previous = setLogSink((line) => { lines.push(line); });
    try {
      const text = { name: 'Exemplo', summary: 'Um exemplo.' };
      const directory = await catalog({ 'a.json': { ...definition, id: 'once-only', translations: { 'pt-BR': text, 'xx-YY': text } } });
      await loadContentPacks(directory);
      await loadContentPacks(directory);
      const warnings = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((w) => w.event === 'packs.language_unlisted');
      expect(warnings.map((w) => [w.pack, w.language])).toEqual([['once-only', 'xx-YY']]);
    } finally { setLogSink(previous); }
  });
  it('names the file in the warning when the definition has no string id', async () => {
    const lines: string[] = [];
    const previous = setLogSink((line) => { lines.push(line); });
    try {
      const text = { name: 'Exemplo', summary: 'Um exemplo.' };
      await expect(loadContentPacks(await catalog({ 'no-id-pack.json': { ...definition, id: { nested: true }, translations: { 'xx-YY': text } } }))).rejects.toThrow();
      const warnings = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((w) => w.event === 'packs.language_unlisted');
      expect(warnings.map((w) => [w.pack, w.language])).toEqual([['no-id-pack.json', 'xx-YY']]);
    } finally { setLogSink(previous); }
  });
  it('still fails the strict schema for an unlisted tag, which is what keeps shipped packs honest', () => {
    const text = { name: 'Exemplo', summary: 'Um exemplo.' };
    expect(contentPackSchema.safeParse({ ...definition, translations: { 'xx-YY': text } }).success).toBe(false);
    expect(contentPackSchema.safeParse({ ...definition, translations: { 'pt-BR': text } }).success).toBe(true);
  });
  it('lists only listed languages in every shipped pack', async () => {
    const directory = fileURLToPath(new URL('../../../../../packs/', import.meta.url));
    for (const name of (await readdir(directory)).filter((file) => file.endsWith('.json')))
      expect(contentPackSchema.safeParse(JSON.parse(await readFile(join(directory, name), 'utf8'))).success, name).toBe(true);
  });
  it('rejects malformed JSON and duplicate pack identities', async () => {
    const directory = await catalog({ 'a.json': definition });
    await writeFile(join(directory, 'bad.json'), '{');
    await expect(loadContentPacks(directory)).rejects.toThrow();
    await writeFile(join(directory, 'bad.json'), JSON.stringify(definition));
    await expect(loadContentPacks(directory)).rejects.toMatchObject({ code: 'conflict' });
  });
  it('allows an empty catalog and reports an unreadable directory', async () => {
    const directory = await catalog({});
    expect(await loadContentPacks(directory)).toEqual([]);
    await expect(loadContentPacks(join(directory, 'missing'))).rejects.toThrow();
  });
});
