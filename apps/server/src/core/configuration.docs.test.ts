// SPDX-License-Identifier: AGPL-3.0-only
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');

/** Resolve literal names, unions (including array callbacks), and names passed through local helpers. */
function scanVariables(sources: Map<string, string>): Set<string> {
  sources = new Map([...sources].map(([file, source]) => [file.replaceAll('\\', '/'), source]));
  const options: ts.CompilerOptions = { allowJs: true, target: ts.ScriptTarget.ESNext, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = file => sources.has(file.replaceAll('\\', '/')) || fileExists(file);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (file, languageVersion, onError, shouldCreateNewSourceFile) => {
    const source = sources.get(file.replaceAll('\\', '/'));
    return source === undefined ? getSourceFile(file, languageVersion, onError, shouldCreateNewSourceFile)
      : ts.createSourceFile(file, source, languageVersion, true);
  };
  const program = ts.createProgram([...sources.keys()], options, host), checker = program.getTypeChecker();
  const files = [...sources.keys()].map((file) => program.getSourceFile(file)!);
  const scannedFiles = new Set(files);
  const calls = new Map<ts.Node, ts.CallExpression[]>();
  function visit(node: ts.Node, fn: (node: ts.Node) => void) {
    fn(node); ts.forEachChild(node, (child) => visit(child, fn));
  }
  for (const file of files) visit(file, (node) => {
    if (!ts.isCallExpression(node)) return;
    const declaration = checker.getResolvedSignature(node)?.declaration;
    if (declaration) calls.set(declaration, [...(calls.get(declaration) ?? []), node]);
  });
  function literalNames(type: ts.Type): string[] | undefined {
    if (type.isStringLiteral()) return [type.value];
    if (!type.isUnion()) return undefined;
    const names = type.types.map(literalNames);
    return names.every((part) => part !== undefined) ? names.flat() : undefined;
  }
  function unresolved(node: ts.Node): never {
    const file = node.getSourceFile(), { line } = file.getLineAndCharacterOfPosition(node.getStart());
    throw new Error(`Unresolved environment variable at ${file.fileName}:${line + 1}: ${node.getText()}`);
  }
  // With noResolve, only direct local calls can supply a helper's complete argument set.
  const checkedHelpers = new Set<ts.SignatureDeclaration>();
  function assertLocalCalls(fn: ts.SignatureDeclaration) {
    if (checkedHelpers.has(fn)) return;
    const declaration = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(fn.parent) ? fn.parent : undefined;
    if (!declaration?.name || !ts.isIdentifier(declaration.name)) unresolved(fn);
    const symbol = checker.getSymbolAtLocation(declaration.name);
    if (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) unresolved(declaration);
    for (const file of files) visit(file, node => {
      if (ts.isExportSpecifier(node) && checker.getExportSpecifierLocalTargetSymbol(node) === symbol) unresolved(node);
      if (!ts.isIdentifier(node) || node === declaration.name || checker.getSymbolAtLocation(node) !== symbol) return;
      if (!ts.isCallExpression(node.parent) || node.parent.expression !== node) unresolved(node);
    });
    checkedHelpers.add(fn);
  }
  function argumentParameters({ parameters }: ts.SignatureDeclaration) {
    const first = parameters[0];
    return first && ts.isIdentifier(first.name) && first.name.text === 'this' ? parameters.slice(1) : parameters;
  }
  function namesAt(expression: ts.Expression, visiting = new Set<ts.Node>()): string[] {
    const names = literalNames(checker.getTypeAtLocation(expression));
    if (names) return names;
    const parameter = checker.getSymbolAtLocation(expression)?.valueDeclaration;
    if (parameter && ts.isParameter(parameter) && !visiting.has(parameter)) {
      const fn = parameter.parent;
      assertLocalCalls(fn);
      const index = argumentParameters(fn).indexOf(parameter);
      const arguments_ = (calls.get(fn) ?? []).map((call) => call.arguments[index]);
      if (arguments_.length && arguments_.every((argument) => argument !== undefined)) {
        return arguments_.flatMap((argument) => namesAt(argument, new Set([...visiting, parameter])));
      }
    }
    return unresolved(expression);
  }
  const names = new Set<string>();
  function environmentObject(expression: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression)) return environmentObject(expression.expression);
    if (ts.isBinaryExpression(expression) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(expression.operatorToken.kind))
      return environmentObject(expression.left) || environmentObject(expression.right);
    return /(?:^|\.)env$/.test(expression.getText().replaceAll(/\s/g, ''));
  }
  function canonicalDestination(expression: ts.Expression): boolean {
    let node: ts.Node = expression;
    while (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent) || ts.isNonNullExpression(node.parent)
      || ts.isSpreadAssignment(node.parent) || ts.isObjectLiteralExpression(node.parent)
      || ts.isBinaryExpression(node.parent) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.parent.operatorToken.kind)) node = node.parent;
    const parent = node.parent;
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) return true;
    if (ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name) && parent.name.text === 'env') return true;
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.initializer === node)
      return ts.isIdentifier(parent.name) && parent.name.text === 'env';
    // Passing the environment to another canonical reader preserves the names that reader scans.
    if (ts.isCallExpression(parent)) {
      const index = parent.arguments.indexOf(node as ts.Expression);
      if (index < 0) return false;
      const declaration = checker.getResolvedSignature(parent)?.declaration;
      if (!declaration) return false;
      const callee = parent.expression;
      if (index === 0 && parent.arguments.length === 1 && ts.isPropertyAccessExpression(callee)
        && callee.name.text === 'values' && ts.isIdentifier(callee.expression) && callee.expression.text === 'Object'
        && ts.isInterfaceDeclaration(declaration.parent) && declaration.parent.name.text === 'ObjectConstructor'
        && program.isSourceFileDefaultLibrary(declaration.getSourceFile())) {
        const receiver = checker.getSymbolAtLocation(callee.expression)?.valueDeclaration;
        return !!receiver && program.isSourceFileDefaultLibrary(receiver.getSourceFile());
      }
      if (!('body' in declaration) || !declaration.body || !scannedFiles.has(declaration.getSourceFile())) return false;
      const symbol = checker.getSymbolAtLocation(callee);
      const target = symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
      const value = target?.valueDeclaration;
      const implementation = value && (ts.isVariableDeclaration(value) || ts.isPropertyAssignment(value) || ts.isPropertyDeclaration(value))
        ? value.initializer : value;
      if (implementation !== declaration) return false;
      const parameter = argumentParameters(declaration)[index];
      return !!parameter && ts.isIdentifier(parameter.name) && parameter.name.text === 'env';
    }
    return false;
  }
  for (const file of files) visit(file, (node) => {
    // Reject destructuring and aliases instead of silently losing their subsequent reads.
    if (ts.isIdentifier(node) && node.text === 'env') {
      const parent = node.parent;
      // Binding names and property names are declarations/labels, not an escaping environment value.
      const binding = (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)) && parent.name === node;
      const property = (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node;
      const store = ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(parent.left) && parent.left.expression.kind === ts.SyntaxKind.ThisKeyword && parent.left.name.text === 'env';
      // A specifier may name env only when its own binding stays env; `env as source` would escape the scan.
      const specifier = (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.name.text === 'env'
        || ts.isNamespaceImport(parent) || ts.isImportClause(parent) || ts.isNamespaceExport(parent);
      const typeQuery = ts.isTypeQueryNode(parent);
      const parameterBinding = ts.isBindingElement(parent) && parent.name === node
        && ts.isObjectBindingPattern(parent.parent) && ts.isParameter(parent.parent.parent);
      if (!binding && !property && !store && !specifier && !typeQuery && !parameterBinding
        && !ts.isShorthandPropertyAssignment(parent) && !canonicalDestination(node)) unresolved(node);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && /(?:^|\.)env$/.test(node.initializer.getText().replaceAll(/\s/g, ''))
      && (!ts.isIdentifier(node.name) || node.name.text !== 'env')) unresolved(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && /(?:^|\.)env$/.test(node.right.getText().replaceAll(/\s/g, ''))
      && !(ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword && node.left.name.text === 'env'
        && ts.isIdentifier(node.right) && node.right.text === 'env')) unresolved(node);
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'env') {
      const parent = node.parent;
      const access = (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node;
      const store = ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && node.expression.kind === ts.SyntaxKind.ThisKeyword && ts.isIdentifier(parent.right) && parent.right.text === 'env';
      if (!access && !store && !canonicalDestination(node)) unresolved(node);
    }
    if (!environmentObject(node.expression)) return;
    const found = ts.isPropertyAccessExpression(node) ? [node.name.text] : namesAt(node.argumentExpression);
    for (const name of found) if (/^[A-Z][A-Z0-9_]*$/.test(name)) names.add(name);
  });
  return names;
}

/** Variables the running server or a `gym-app` command reads: tests, fixtures and browser checks are left out. */
let cachedServerVariables: Set<string> | undefined;
function serverVariables(): Set<string> {
  if (cachedServerVariables) return cachedServerVariables;
  const files = globSync(['apps/server/src/**/*.{ts,tsx,mjs}', 'packages/db/src/**/*.{ts,tsx,mjs}'], { cwd: root })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !/\.test\.[^/]+$|\.test-helper\.[^/]+$|\.mobile-check\.mjs$|\/mobile-check\.mjs$|browser-check\.[^/]+$|\/testing\/|\/scenarios\/|vitest\.[^/]*config\.ts$/.test(file));
  cachedServerVariables = scanVariables(new Map(files.map((file) => [resolve(root, file), read(file)])));
  return cachedServerVariables;
}
/** The image's start-up scripts. */
const containerScripts = () => globSync('deploy/container/*.sh', { cwd: root });
/** Variables the deployment Compose files (the installer's and the one-file install's) interpolate, and those the image's start-up scripts read. */
function composeVariables(): Set<string> {
  const sources = ['deploy/compose.yaml', 'deploy/compose.nas.yaml', ...containerScripts()];
  return new Set(sources.flatMap((file) => [...read(file).matchAll(/\$\{([A-Z][A-Z0-9_]+)/g)].map(([, name]) => name!)));
}
/** Variables the host scripts (installer and updater) read from the install's `.env`. */
function hostVariables(): Set<string> {
  return new Set(globSync('deploy/*.sh', { cwd: root })
    .flatMap((file) => [...read(file).matchAll(/\bread_env ([A-Z][A-Z0-9_]+)/g)].map(([, name]) => name!)));
}
/** The variables named in the first column of configuration.md's tables. */
function documentedVariables(): Set<string> {
  return new Set(read('docs/configuration.md').split('\n')
    .flatMap((line) => /^\| `([A-Z][A-Z0-9_]+)` \|/.exec(line)?.[1] ?? []));
}

describe('docs/configuration.md', () => {
  it('scans TSX and JavaScript, both bracket quotes, and dynamic reads through helpers and arrays', () => {
    const sources = new Map([
      [resolve(root, 'scan-fixture.tsx'), `
        const env: Record<string, string> = {};
        env.DIRECT; env['SINGLE_QUOTED']; env["DOUBLE_QUOTED"];
        const options = { env }; options.env.QUALIFIED; options.env['QUALIFIED_BRACKET'];
        const names = ['ARRAY_FIRST', 'ARRAY_SECOND'] as const;
        names.find((name) => env[name]);
        function required(name: string) { return env[name]; }
        required('HELPER_FIRST'); required("HELPER_SECOND");
      `],
      [resolve(root, 'scan-fixture.mjs'), `process.env.MJS_VARIABLE; process.env["MJS_BRACKET"];`],
    ]);
    expect([...scanVariables(sources)].sort()).toEqual([
      'ARRAY_FIRST', 'ARRAY_SECOND', 'DIRECT', 'DOUBLE_QUOTED', 'HELPER_FIRST', 'HELPER_SECOND',
      'MJS_BRACKET', 'MJS_VARIABLE', 'QUALIFIED', 'QUALIFIED_BRACKET', 'SINGLE_QUOTED',
    ]);
  });
  it('rejects dynamic reads it cannot resolve instead of silently missing a variable', () => {
    expect(() => scanVariables(new Map([[resolve(root, 'scan-fixture.ts'),
      'declare const env: Record<string, string>, name: string; env[name];']])))
      .toThrow('Unresolved environment variable');
  });
  it('allows env as the canonical name, including an injected environment fallback', () => {
    expect([...scanVariables(new Map([[resolve(root, 'scan-fixture.ts'),
      'declare const options: { env?: Record<string, string> }; const env = options.env ?? process.env; env.CANONICAL;']]))])
      .toEqual(['CANONICAL']);
  });
  it.each([
    'const { X } = process.env;',
    'const source = process.env; source.X;',
    'let source; source = process.env; source.X;',
    'function read(source = process.env) { return source.X; }',
    'function load(cfg: Record<string, string>) { return cfg.X; } load(process.env);',
    'const source = { ...process.env }; source.X;',
    'let source; source ??= process.env; source.X;',
    'function load(cfg: Record<string, string>) { return cfg.X; } function read(env: Record<string, string>) { load(env); }',
    'const env = {}; const source = { ...env }; source.X;',
    'const env = {}; let source; source ??= env; source.X;',
    'const env = {}; function read(source = env) { return source.X; }',
    'const env = {}; const read: (env: Record<string, string>) => string = source => source.HIDDEN; read(env);',
    'function shape(env: Record<string, string>) { return env.VISIBLE; } const read: typeof shape = source => source.HIDDEN; read(process.env);',
    'function read(this: void, env: Record<string, string>, source: Record<string, string>) { return source.HIDDEN; } read({}, process.env);',
    'export {}; const env = {}; const Object = { values(source: Record<string, string>) { return source.HIDDEN; } }; Object.values(env);',
    'export {}; const env = {}; declare const Object: ObjectConstructor; Object.values(env);',
    "export function required(name: string) { return process.env[name]; } required('LOCAL');",
    "function read(name: string) { return process.env[name]; } read('LOCAL'); ['CALLBACK'].map(read);",
    "function read(name: string) { return process.env[name]; } read('LOCAL'); export { read };",
    "import { env as source } from 'node:process'; source.X;",
    "import { env } from 'node:process'; export { env as source };",
    'const wrap = <T>(fn: T) => fn; const read = wrap((env: Record<string, string>) => env.WRAPPED); read(process.env);',
  ])('rejects incomplete environment scans: %s', source => {
    expect(() => scanVariables(new Map([[resolve(root, 'scan-fixture.ts'), source]]))).toThrow('Unresolved environment variable');
  });
  it('allows canonical defaults, calls, and storing the canonical environment on this', () => {
    expect([...scanVariables(new Map([[resolve(root, 'scan-fixture.ts'), `
      class Reader { env: Record<string, string>; constructor(env: Record<string, string>) { this.env = env; } read() { return this.env.STORED; } }
      function read(env = process.env) { return env.DEFAULT; } read(process.env);
      const env = { ...process.env }; env.COPY;
      const options = { env: process.env }; options.env.OPTION;
      (options.env ?? process.env).FALLBACK;
      Object.values(env).some(value => value === 'forbidden');
    `]]))].sort()).toEqual(['COPY', 'DEFAULT', 'FALLBACK', 'OPTION', 'STORED']);
  });
  it('follows calls to scanned functions and skips an explicit this parameter', () => {
    expect([...scanVariables(new Map([
      [resolve(root, 'scan-reader.ts'), `
        export function read(this: void, env: Record<string, string>, other: object) { return env.READER; }
      `],
      [resolve(root, 'scan-caller.ts'), `
        import { read as importedRead } from './scan-reader.js';
        importedRead(process.env, {});
        function read(this: void, env: Record<string, string>, other: object) { return env.LOCAL; }
        read(process.env, {});
        const readArrow = (env: Record<string, string>) => env.ARROW;
        readArrow(process.env);
        function readKey(this: void, key: string) { return process.env[key]; }
        readKey('KEY');
      `],
    ]))].sort()).toEqual(['ARROW', 'KEY', 'LOCAL', 'READER']);
  });
  it.each([
    ['object-literal', 'const helpers = { read: (env: Record<string, string>) => env.PROPERTY }; helpers.read(process.env);', 'PROPERTY'],
    ['class', 'class Reader { read = (env: Record<string, string>) => env.FIELD; } new Reader().read(process.env);', 'FIELD'],
  ])('follows helpers held in %s properties', (_shape, source, name) => {
    expect([...scanVariables(new Map([[resolve(root, 'scan-fixture.ts'), source]]))]).toEqual([name]);
  });
  it('accepts env declarations in specifiers, destructured parameters and type queries', () => {
    expect([...scanVariables(new Map([[resolve(root, 'scan-shapes.ts'), `
      import { env } from 'node:process'; export { env }; type Environment = typeof env;
      function read({ env }: { env: Environment }) { return env.PARAMETER; }
    `]]))]).toEqual(['PARAMETER']);
  });
  it('rejects an exported helper even when another source calls it', () => {
    expect(() => scanVariables(new Map([
      [resolve(root, 'scan-helper.ts'), "export function required(name: string) { return process.env[name]; } required('LOCAL');"],
      [resolve(root, 'scan-caller.ts'), "import { required } from './scan-helper'; required('IMPORTED');"],
    ]))).toThrow('Unresolved environment variable');
  });
  it('lists every variable the deployment Compose file uses', () => {
    const documented = documentedVariables();
    expect(containerScripts().length).toBeGreaterThan(0);
    expect(composeVariables()).toContain('APP_IMAGE');
    expect(documented.size).toBeGreaterThan(40);
    expect([...composeVariables()].filter((name) => !documented.has(name)).sort()).toEqual([]);
  });
  it('lists every variable the host scripts read', () => {
    const documented = documentedVariables();
    expect(hostVariables()).toContain('RELEASE_REPOSITORY');
    expect(documented.size).toBeGreaterThan(40);
    expect([...hostVariables()].filter((name) => !documented.has(name)).sort()).toEqual([]);
  });
  describe('the real sources', () => {
    // The whole-source scan can pass 30 s on a slow Windows runner; later calls read the cache.
    beforeAll(() => { serverVariables(); }, 120_000);
    it('lists every variable the server reads', () => {
      const documented = documentedVariables();
      expect(serverVariables()).toContain('APP_ENCRYPTION_KEY');
      expect([...serverVariables()].filter((name) => !documented.has(name)).sort()).toEqual([]);
    });
    it('lists only variables something still reads', () => {
      const used = new Set([...serverVariables(), ...composeVariables(), ...hostVariables()]);
      expect(documentedVariables().size).toBeGreaterThan(40);
      expect([...documentedVariables()].filter((name) => !used.has(name)).sort()).toEqual([]);
    });
    it('finds the variables it checks', () => {
      // A broken scan would pass the checks above vacuously.
      expect(serverVariables()).toContain('APP_ENCRYPTION_KEY');
      expect(serverVariables()).toContain('BACKUP_STAGING_DIR');
    });
  });
});
