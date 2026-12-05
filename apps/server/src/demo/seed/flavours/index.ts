// SPDX-License-Identifier: AGPL-3.0-only
import { flavourFiles } from './flavours.gen.js';
import type { DemoClassTemplate, DemoFlavour } from './types.js';

export type { DemoFlavour } from './types.js';
/** The names of the programs a class of the schedule belongs to: its own, or its track's. */
export const classPrograms = (flavour: DemoFlavour, item: DemoClassTemplate): readonly string[] =>
  item.programs ?? [flavour.programs[item.track]];
/** The flavour a gym gets when none is named: a sandbox whose settings name none, or `pnpm seed` without `--flavour`. */
export const defaultFlavourId = 'bjj';

/** Every flavour in this folder, by id. A file whose flavour names another id is a mistake caught here and by its test. */
export const demoFlavours: ReadonlyMap<string, DemoFlavour> = new Map(flavourFiles.map(([file, flavour]) => {
  if (flavour.id !== file) throw new Error(`Demo flavour file ${file}.ts names the flavour "${flavour.id}"`);
  return [file, flavour];
}));

/** The flavour with this id; without one, the default. An unknown id is refused with the list of known ones. */
export function findFlavour(id?: string): DemoFlavour {
  const found = demoFlavours.get(id ?? defaultFlavourId);
  if (!found) throw new UnknownFlavourError(id!);
  return found;
}
/** The flavour a seed step writes: its context's, or the default. */
export const flavourOf = (context: { readonly flavour?: DemoFlavour }): DemoFlavour => context.flavour ?? findFlavour();
export class UnknownFlavourError extends Error {
  constructor(readonly flavour: string) {
    super(`Unknown demo flavour "${flavour}". Known flavours: ${[...demoFlavours.keys()].sort().join(', ')}`);
    this.name = 'UnknownFlavourError';
  }
}
