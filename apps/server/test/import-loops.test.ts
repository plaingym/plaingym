// SPDX-License-Identifier: AGPL-3.0-only
import { globSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadTimeReads } from '../../../scripts/import-loops.js';
import { isFile } from '../../../scripts/test-imports.js';

const root = fileURLToPath(new URL('../src/', import.meta.url));
const isTest = /\.(?:test|test-helper|d)\.tsx?$/;

it('leaves no server module that reads a value from its own import loop while it loads', () => {
  const files = globSync('**/*.{ts,tsx}', { cwd: root }).filter(file => !isTest.test(file)).map(file => resolve(root, file));
  expect(files.length).toBeGreaterThan(500);
  const name = (file: string) => relative(root, file).replaceAll('\\', '/');
  expect(loadTimeReads(files, file => readFileSync(file, 'utf8'), isFile)
    .map(found => `${name(found.file)}:${found.line} reads ${found.name} while loading, in the loop ${found.loop.map(name).join(' -> ')}`)).toEqual([]);
});

describe('the import loop check', () => {
  /** The reads found in modules given by name, each as `file:line name (loop)`. */
  function scan(sources: Record<string, string>) {
    const texts = new Map(Object.entries(sources).map(([name, text]) => [resolve(root, name), text]));
    return loadTimeReads([...texts.keys()], file => texts.get(file)!, file => texts.has(file))
      .map(({ file, line, name, loop }) => `${relative(root, file)}:${line} ${name} (${loop.map(step => relative(root, step)).join(' -> ')})`);
  }
  const caller = `import { step } from './step.js';\nexport const action = 'a';\nexport const job = () => step;`;

  it('names the file, the import and the loop of a value read while loading', () => {
    expect(scan({ 'caller.ts': caller, 'step.ts': `import { action } from './caller.js';\nexport const step = { actions: [action] };` }))
      .toEqual(['step.ts:2 action (step.ts -> caller.ts -> step.ts)']);
  });
  it('finds one through a re-export, wherever the value is defined', () => {
    const step = `import { action } from './index.js';\nexport const step = { actions: [action] };`;
    expect(scan({ 'index.ts': `export { action } from './caller.js';`, 'caller.ts': caller, 'step.ts': step }))
      .toEqual(['step.ts:2 action (step.ts -> index.ts -> caller.ts -> step.ts)']);
    expect(scan({ 'index.ts': `export * from './step.js';\nexport * from './names.js';`, 'names.ts': `export const action = 'a';`, 'step.ts': step }))
      .toEqual(['step.ts:2 action (step.ts -> index.ts -> step.ts)']);
  });
  it.each([
    ['a call to a local function', `const actions = () => [action];\nexport const step = actions();`],
    ['a local function that calls another', `function inner() { return action; }\nfunction outer() { return inner(); }\nexport const step = outer();`],
    ['a function called where it is written', `export const step = (() => [action])();`],
    ['an array callback', `export const step = ['a'].map(name => name + action);`],
    ['a function whose callback reuses the name', `function list() { const out = [action]; return out.concat(['a'].map(action => action)); }\nexport const step = list();`],
    ['a function whose inner block reuses the name', `function list() { { const action = 1; void action; } return action; }\nexport const step = list();`],
    ['a local class', `class Step { actions = [action]; }\nexport const step = new Step();`],
    ['a static property', `export class step { static actions = [action]; }`],
    ['a base class', `export class step extends action {}`],
    ['a computed name', `export const step = { [action]: 1 };`],
    ['a shorthand property', `export const step = { action };`],
    ['a default export', `export const step = 1;\nexport default action;`],
    ['a destructured default', `export const { step = action } = {} as { step?: string };`],
  ])('finds one in %s', (_kind, text) => {
    expect(scan({ 'caller.ts': caller, 'step.ts': `import { action } from './caller.js';\n${text}` })).toHaveLength(1);
  });
  it('finds one through a namespace and a default import', () => {
    expect(scan({ 'caller.ts': caller, 'step.ts': `import * as names from './caller.js';\nexport const step = names.action;` })).toHaveLength(1);
    expect(scan({ 'caller.ts': `import './step.js';\nexport default 'a';`, 'step.ts': `import action from './caller.js';\nexport const step = [action];` }))
      .toHaveLength(1);
  });
  it.each([
    ['a getter', `export const step = { get actions() { return [action]; } };`],
    ['a function nothing calls while loading', `export const step = () => [action];\nexport function other(name = action) { return name; }`],
    ['a method and an instance property', `export class step { actions = [action]; read() { return action; } }`],
    ['a handler given to another function', `declare function route(handler: () => string): void;\nexport const step = route(() => action);`],
    ['a type', `export const step: typeof action = 'a';\nexport type Action = typeof action;`],
    ['a property of the same name', `export const step = { action: 1 }.action;`],
    ['a parameter of the same name', `export const step = ['a'].map(action => action);`],
    ['a block\'s or loop\'s own variable of the same name', `export const step = 1;\n{ const action = 2; void action; }\nfor (const action of ['a']) void action;`],
    ['a called function\'s own variable of the same name', `function list() { const { action } = { action: 1 }; return [1].map(() => action); }\nexport const step = list();`],
    ['an export', `export const step = 1;\nexport { action };`],
  ])('allows %s', (_kind, text) => {
    expect(scan({ 'caller.ts': caller, 'step.ts': `import { action } from './caller.js';\n${text}` })).toEqual([]);
  });
  it('allows a load-time read when the imported module doesn\'t lead back, or only by type', () => {
    const step = `import { action } from './caller.js';\nexport const step = [action];`;
    expect(scan({ 'caller.ts': `export const action = 'a';`, 'step.ts': step })).toEqual([]);
    expect(scan({ 'caller.ts': `import type { step } from './step.js';\nexport const action = 'a';`, 'step.ts': step })).toEqual([]);
  });
});
