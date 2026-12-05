// SPDX-License-Identifier: AGPL-3.0-only
import type { DemoFlavour } from './seed/flavours/types.js';

/**
 * The flavour files with two fixtures beside the real ones, for tests of an install that runs several flavours:
 * `judo` (the jiu-jitsu flavour's content under the judo club's name; a real `judo.ts` is replaced) and `fixture-rankless`
 * (no ranks). Import it inside the mock's factory, which runs before the test file's imports:
 * `vi.mock('<path>/seed/flavours/flavours.gen.js', async original => (await import('<path>/flavours.test-helper.js')).withFixtureFlavours(original))`.
 */
export async function withFixtureFlavours(original: () => Promise<{ flavourFiles: readonly (readonly [string, DemoFlavour])[] }>) {
  const { flavourFiles } = await original();
  const bjj = flavourFiles.find(([id]) => id === 'bjj')![1];
  const judo: DemoFlavour = { ...bjj, id: 'judo', gymName: 'Riverside Judo Club' };
  // A flavour without ranks holds no promotion criteria.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Taken out of the copy.
  const { criteria: _criteria, ...content } = bjj;
  const rankless: DemoFlavour = { ...content, id: 'fixture-rankless', gymName: 'Riverside Strength', ranks: false, promotions: {},
    student: { ...bjj.student, promotions: [] } };
  return { flavourFiles: [...flavourFiles.filter(([id]) => id !== 'judo' && id !== 'fixture-rankless'), ['judo', judo] as const, ['fixture-rankless', rankless] as const] };
}
