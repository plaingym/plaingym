// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentType } from 'react';
import type { CredentialSettings, CredentialType } from '@plaingym/shared/contracts';
import type { CredentialClient } from './api.js';

/** A panel in a credential type's editor, below its core fields: a file `options/<name>.type.tsx`. */
export interface CredentialTypeOptionProps {
  type: CredentialType;
  client: CredentialClient;
  /** Call after saving, so the section reloads its types. */
  saved(): void;
}
/** A panel under the type list for the gym's own credential options: a file `options/<name>.gym.tsx`. */
export interface CredentialGymOptionProps {
  settings: CredentialSettings;
  types: readonly CredentialType[];
  client: CredentialClient;
  saved(): void;
}
/** Each option file default-exports its panel; `order` places it (lower first, then by file name). */
export interface OptionModule<Props> {
  default: ComponentType<Props>;
  order?: number;
}
export interface OptionPanel<Props> {
  id: string;
  Panel: ComponentType<Props>;
}

export function optionPanels<Props>(modules: Record<string, OptionModule<Props>>): readonly OptionPanel<Props>[] {
  return Object.entries(modules)
    .sort(([a, left], [b, right]) => (left.order ?? 0) - (right.order ?? 0) || (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, module]) => ({ id: path, Panel: module.default }));
}

let typePanels: readonly OptionPanel<CredentialTypeOptionProps>[] | undefined;
let gymPanels: readonly OptionPanel<CredentialGymOptionProps>[] | undefined;
/**
 * The panels later options add without touching this feature's other files: one new file each. Vite expands the globs
 * when it builds; they run on first use, so a bundler without them (the registry test's esbuild) can still load this file.
 */
export const typeOptionPanels = () =>
  typePanels ??= optionPanels(import.meta.glob<OptionModule<CredentialTypeOptionProps>>('./options/*.type.tsx', { eager: true }));
export const gymOptionPanels = () =>
  gymPanels ??= optionPanels(import.meta.glob<OptionModule<CredentialGymOptionProps>>('./options/*.gym.tsx', { eager: true }));
