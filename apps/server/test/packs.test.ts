// SPDX-License-Identifier: AGPL-3.0-only
import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { contentPackSchema } from '@plaingym/shared';

const directory = new URL('../../../packs/', import.meta.url);
const packIds = ['bjj', 'judo', 'karate', 'muay-thai', 'functional-fitness', 'taekwondo'] as const;

async function loadPack(id: typeof packIds[number]) {
  const input: unknown = JSON.parse(await readFile(new URL(id + '.json', directory), 'utf8'));
  return contentPackSchema.parse(input);
}

describe('bundled discipline content packs', () => {
  it('ships exactly the six discipline packs with unique IDs', async () => {
    const files = (await readdir(directory)).filter(file => file.endsWith('.json')).sort();
    expect(files).toEqual(packIds.map(id => id + '.json').sort());
    const packs = await Promise.all(packIds.map(loadPack));
    expect(new Set(packs.map(pack => pack.id)).size).toBe(packIds.length);
  });

  it.each(packIds)('%s loads from disk and satisfies the v1 schema', async id => {
    const pack = await loadPack(id);
    expect(pack.id).toBe(id);
    expect(pack.version).toBe(1);
    expect(pack.$comment).toBe('SPDX-License-Identifier: AGPL-3.0-only');
    expect(pack.programs.length).toBeGreaterThan(0);
    expect(pack.classTags.length).toBeGreaterThan(0);
    for (const system of pack.rankSystems) {
      for (const rank of system.ranks) expect(rank.color).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it('keeps the adult BJJ belt progression and stripe/degree counts', async () => {
    const pack = await loadPack('bjj');
    const system = pack.rankSystems.find(system => system.id === 'bjj-adult')!;
    expect(system.ranks.map(rank => rank.id)).toEqual([
      'white', 'blue', 'purple', 'brown', 'black', 'red-black', 'red-white', 'red',
    ]);
    expect(system.ranks.map(rank => rank.subRanks.length)).toEqual([4, 4, 4, 4, 6, 0, 0, 0]);
    expect(pack.programs.filter(program => program.id !== 'bjj-kids')
      .every(program => program.rankSystemId === system.id)).toBe(true);
  });

  it('gives kids BJJ its own youth progression without prescribing stripes', async () => {
    const pack = await loadPack('bjj');
    const system = pack.rankSystems.find(system => system.id === 'bjj-youth')!;
    expect(system.ranks.map(rank => rank.id)).toEqual([
      'white', 'grey-white', 'grey', 'grey-black', 'yellow-white', 'yellow', 'yellow-black',
      'orange-white', 'orange', 'orange-black', 'green-white', 'green', 'green-black',
    ]);
    expect(system.ranks.every(rank => rank.subRanks.length === 0)).toBe(true);
    expect(pack.programs.find(program => program.id === 'bjj-kids')?.rankSystemId).toBe(system.id);
  });

  it.each([
    { id: 'judo', kyuCount: 6, adult: 'judo-canada', youth: 'judo-canada-junior', youthDan: 1 },
    { id: 'karate', kyuCount: 9, adult: 'karate-north-american', youth: 'karate-youth', youthDan: 0 },
  ] as const)('$id orders kyu downward and dan upward, for adults and for kids', async ({ id, kyuCount, adult, youth, youthDan }) => {
    const pack = await loadPack(id);
    expect(pack.rankSystems.map(system => system.id)).toEqual([adult, youth]);
    const kyu = Array.from({ length: kyuCount }, (_, i) => 'kyu-' + (kyuCount - i));
    expect(pack.rankSystems[0]!.ranks.map(rank => rank.id)).toEqual([
      ...kyu, ...Array.from({ length: 10 }, (_, i) => 'dan-' + (i + 1)),
    ]);
    // The kids' system has the same kyu ranks, and at most the first dan.
    expect(pack.rankSystems[1]!.ranks.map(rank => rank.id)).toEqual([
      ...kyu, ...Array.from({ length: youthDan }, (_, i) => 'dan-' + (i + 1)),
    ]);
  });

  it('grades taekwondo geup to dan for adults and geup to poom for juniors, each poom matched by a dan', async () => {
    const pack = await loadPack('taekwondo');
    const [adult, junior] = pack.rankSystems;
    expect(pack.programs.map(program => program.rankSystemId)).toEqual([adult!.id, junior!.id]);
    const geup = Array.from({ length: 10 }, (_, i) => 'geup-' + (10 - i));
    expect(adult!.ranks.map(rank => rank.id)).toEqual([...geup, ...Array.from({ length: 9 }, (_, i) => 'dan-' + (i + 1))]);
    expect(junior!.ranks.map(rank => rank.id)).toEqual([...geup, ...Array.from({ length: 4 }, (_, i) => 'poom-' + (i + 1))]);
    // A poom is a junior black belt that becomes the dan of the same number: 1st to 3rd from age 15, 4th from 18.
    // So the junior system's name gives no single age.
    expect(junior!.name).toBe('Taekwondo (Kukkiwon junior geup and poom)');
    for (const poom of junior!.ranks.filter(rank => rank.id.startsWith('poom-')))
      expect(adult!.ranks.map(rank => rank.id)).toContain(poom.id.replace('poom-', 'dan-'));
    expect(pack.classTags.map(tag => tag.name)).toEqual(['Fundamentals', 'All Levels', 'Poomsae', 'Sparring', 'Kicking Drills']);
    expect(pack.timerPresets!.map(({ rounds, roundSeconds }) => [rounds, roundSeconds])).toEqual([[3, 120]]);
  });

  it.each(['muay-thai', 'functional-fitness'] as const)(
    '%s supplies classes without imposing a grading scheme',
    async id => {
      const pack = await loadPack(id);
      expect(pack.rankSystems).toEqual([]);
      expect(pack.programs.every(program => program.rankSystemId === undefined)).toBe(true);
    },
  );
});
