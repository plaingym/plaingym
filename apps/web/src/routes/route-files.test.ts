// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const routesDir = dirname(fileURLToPath(import.meta.url));
/** A file the route generator reads as a route: a script that isn't a test file (`routeFileIgnorePattern`). */
const isRouteSource = (name: string) => /\.(ts|tsx|js|jsx)$/.test(name) && !/\.test\.tsx?$/.test(name);
/**
 * A route file's export lines other than its `Route`, and 'no Route export' when it has none: the router plugin
 * leaves an exported component in the entry chunk.
 */
function exportProblems(text: string): string[] {
  const lines = text.split('\n').map(line => line.trimEnd()).filter(line => /^export\b/.test(line));
  const others = lines.filter(line => !line.startsWith('export const Route = '));
  return others.length < lines.length ? others : [...others, 'no Route export'];
}

describe('route files', () => {
  it('exports only its Route from every route file but __root.tsx', () => {
    const checked: string[] = [];
    const problems: Record<string, string[]> = {};
    for (const entry of readdirSync(routesDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !isRouteSource(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      const path = relative(routesDir, file).replaceAll('\\', '/');
      if (path === '__root.tsx') continue;
      checked.push(path);
      const found = exportProblems(readFileSync(file, 'utf8'));
      if (found.length > 0) problems[path] = found;
    }
    expect(checked).toEqual(expect.arrayContaining([
      'index.tsx',
      'login.tsx',
      'demo.tsx',
      'admin/route.tsx',
      'admin/settings/index.tsx',
      'kiosk/route.tsx',
      'portal/billing/index.tsx',
    ]));
    expect(checked.filter(path => /\.test\.tsx?$/.test(path))).toEqual([]);
    expect(problems).toEqual({});
  });

  it('names an exported component, any other export and a missing Route', () => {
    const route = "export const Route = createFileRoute('/x')({ component: Page });";
    expect(exportProblems('function Page() {}\n' + route + '\n')).toEqual([]);
    expect(exportProblems('export function Page() {}\n' + route + '\n')).toEqual(['export function Page() {}']);
    expect(exportProblems('function Page() {}\nexport { Page };\n' + route + '\n')).toEqual(['export { Page };']);
    expect(exportProblems('export default function Page() {}\r\n' + route + '\r\n'))
      .toEqual(['export default function Page() {}']);
    expect(exportProblems('export function renderPage() {}\n'))
      .toEqual(['export function renderPage() {}', 'no Route export']);
    expect(exportProblems('')).toEqual(['no Route export']);
  });

  it('reads a helper file as a route file and leaves test files out', () => {
    for (const name of ['index.tsx', 'route.ts', 'render.test-helper.tsx']) {
      expect(isRouteSource(name), name).toBe(true);
    }
    for (const name of ['login.test.tsx', 'route-files.test.ts', 'README.md', 'styles.css']) {
      expect(isRouteSource(name), name).toBe(false);
    }
  });
});
