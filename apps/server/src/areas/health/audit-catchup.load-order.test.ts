// SPDX-License-Identifier: AGPL-3.0-only
import { globSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { parseTestImports, resolveTestImport } from '../../../../../scripts/test-imports.js';

const root = fileURLToPath(new URL('../../', import.meta.url)), entry = 'core/ensure-caught-up.ts';
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');
/** The server modules a module imports at run time. */
const imports = (file: string) => parseTestImports(file, read(file)).references.flatMap(({ specifier }) => {
  const target = resolveTestImport(resolve(root, file), specifier);
  return target ? [relative(root, target).replaceAll('\\', '/')] : [];
});
/** Every server module a module leads to, itself included. */
function reached(file: string): ReadonlySet<string> {
  const found = new Set([file]);
  for (const next of found) for (const target of imports(next)) found.add(target);
  return found;
}
const sources = globSync('**/*.ts', { cwd: root }).map(file => file.replaceAll('\\', '/')).filter(file => !/\.test(?:-helper)?\.ts$/.test(file));
const steps = sources.filter(file => file.endsWith('.catchup.ts'));
/** The modules that import `ensureCaughtUp`, then those that only take it as an option. */
const callers = sources.filter(file => /^import \{[^}]*\bensureCaughtUp\b/m.test(read(file)));
const takers = sources.filter(file => !callers.includes(file) && !file.startsWith('core/') && /\bcaughtUp\b/.test(read(file)) && !steps.includes(file));

it('gives every caller an ensureCaughtUp that leads to no step and nothing in areas/', () => {
  expect(callers).toEqual(expect.arrayContaining(['areas/billing/payments.ts', 'areas/members/members.routes.ts', 'areas/settings/integrations.ts']));
  for (const file of callers) {
    expect(imports(file), file).toContain(entry);
    expect(imports(file), file).not.toContain('areas/health/audit-catchup.steps.ts');
  }
  // Callers also take `caughtUpFirst` from the engine.
  for (const module of [entry, 'core/audit-catchup.ts'])
    expect([...reached(module)].filter(file => !file.startsWith('core/'))).toEqual([]);
});

const first = [...new Set([...steps, ...callers, ...takers, ...steps.flatMap(imports)])].sort();
it.each(first)('has every step\'s actions when %s loads first', async file => {
  vi.resetModules();
  await import(/* @vite-ignore */ resolve(root, file));
  const { auditCatchupSteps } = await import('./audit-catchup.steps.js');
  expect(auditCatchupSteps()).toHaveLength(steps.length + 3); // customers.catchup.ts holds two and erasure.catchup.ts three.
  for (const step of auditCatchupSteps()) {
    expect(step.actions.length, step.key).toBeGreaterThan(0);
    expect(step.actions.filter(action => typeof action !== 'string' || !action), step.key).toEqual([]);
  }
});
