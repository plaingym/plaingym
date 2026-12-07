// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const routesDir = dirname(fileURLToPath(import.meta.url));
/** A file the route generator reads as a route: a script that isn't a test file (`routeFileIgnorePattern`). */
const isRouteSource = (name: string) => /\.(ts|tsx|js|jsx)$/.test(name) && !/\.test\.tsx?$/.test(name);
/** The names a variable declaration binds, a destructuring pattern's included. */
const boundNames = (name: ts.BindingName): string[] => ts.isIdentifier(name) ? [name.text]
  : name.elements.flatMap(element => ts.isBindingElement(element) ? boundNames(element.name) : []);
/**
 * What a file exports, read from its syntax tree without running it: `default` and `*` stand for those forms.
 * Only the file's own value is named `Route`; one renamed, re-exported or declared as something else is given as
 * written.
 */
function exportedNames(text: string, fileName: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
  return source.statements.flatMap((statement): string[] => {
    if (ts.isExportAssignment(statement)) return ['default'];
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (!clause) return ['*'];
      if (ts.isNamespaceExport(clause)) return [statement.getText(source)];
      const elsewhere = statement.moduleSpecifier !== undefined || statement.isTypeOnly;
      return clause.elements.map(element => element.name.text === 'Route'
        && (elsewhere || element.isTypeOnly || element.propertyName !== undefined)
        ? statement.getText(source) : element.name.text);
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : [];
    if (!modifiers.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [];
    if (modifiers.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) return ['default'];
    if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap(item => boundNames(item.name));
    const { name } = statement as ts.DeclarationStatement;
    const declared = name?.getText(source);
    return [declared && declared !== 'Route' ? declared : statement.getText(source)];
  });
}
/**
 * A route file's exported names other than `Route`, and 'no Route export' when it lacks that one: the router plugin
 * leaves an exported component in the entry chunk.
 */
function exportProblems(text: string, fileName = 'route.tsx'): string[] {
  const names = exportedNames(text, fileName);
  const others = names.filter(name => name !== 'Route');
  return others.length < names.length ? others : [...others, 'no Route export'];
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
      const found = exportProblems(readFileSync(file, 'utf8'), entry.name);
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
    expect(exportProblems('export function Page() {}\n' + route + '\n')).toEqual(['Page']);
    expect(exportProblems('function Page() {}\nexport { Page };\n' + route + '\n')).toEqual(['Page']);
    expect(exportProblems('export default function Page() {}\r\n' + route + '\r\n')).toEqual(['default']);
    expect(exportProblems('export function renderPage() {}\n')).toEqual(['renderPage', 'no Route export']);
    expect(exportProblems('')).toEqual(['no Route export']);
  });

  it('finds an export wherever it is written, and a Route written in another shape', () => {
    const route = "export const Route = createFileRoute('/x')({ component: Page });";
    expect(exportProblems(route + ' export { Page };')).toEqual(['Page']);
    expect(exportProblems("export const Route = createFileRoute('/x')({}), Extra = Page;")).toEqual(['Extra']);
    expect(exportProblems('  export const Extra = 1;\n' + route)).toEqual(['Extra']);
    expect(exportProblems('/* helper */ export function Page() {}\n' + route)).toEqual(['Page']);
    expect(exportProblems('export const { Page, rest: [Other] } = parts;\n' + route)).toEqual(['Page', 'Other']);
    expect(exportProblems("export * from './parts';\nexport default Page;\n" + route)).toEqual(['*', 'default']);
    expect(exportProblems('export type Search = { id: string };\n' + route)).toEqual(['Search']);
    expect(exportProblems("export const Route: AnyRoute =\n  createFileRoute('/x')({});")).toEqual([]);
    expect(exportProblems("const Route = createFileRoute('/x')({});\nexport { Route };")).toEqual([]);
    expect(exportProblems('const text = `\nexport function Page() {}\n`;\n' + route)).toEqual([]);
    expect(exportProblems('const same = <T>(value: T) => value;\n' + route, 'route.ts')).toEqual([]);
  });

  it('takes no re-exported, renamed or type-only Route for the file\'s own', () => {
    for (const text of ["export { Route } from './parts';", 'export { Page as Route };', "export * as Route from './parts';",
      'export type { Route };', 'export { type Route };', 'export type Route = { id: string };', 'export function Route() {}']) {
      expect(exportProblems(text), text).toEqual([text, 'no Route export']);
    }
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
