// SPDX-License-Identifier: AGPL-3.0-only
import ts from 'typescript';
import { parseTestImports, resolveTestImport } from './test-imports.js';

/** A value a module reads, while it loads, from a module of its own import loop. */
export interface LoadTimeRead {
  readonly file: string;
  readonly line: number;
  /** The local name of the import. */
  readonly name: string;
  /** The loop: the file, the module it imports the name from, and the modules that lead back to the file. */
  readonly loop: readonly string[];
}
interface Module { readonly source: ts.SourceFile; readonly imports: readonly string[]; readonly names: ReadonlyMap<string, string> }
type LocalCode = ts.FunctionLikeDeclaration | ts.ClassLikeDeclaration;

/** Methods that call the function they are given before they return. */
const callsBack = new Set(['map', 'flatMap', 'filter', 'forEach', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'findLast',
  'findLastIndex', 'sort', 'toSorted', 'from', 'groupBy', 'replace', 'replaceAll']);

/**
 * The modules a file loads and the names it imports from them. Only whole `import type` and `export type` declarations
 * load nothing: with `verbatimModuleSyntax`, `import { type A }` still loads its module.
 */
function parseModule(file: string, text: string, exists: (file: string) => boolean): Module {
  const { source } = parseTestImports(file, text), imports = new Set<string>(), names = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier, clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
    if (!specifier || !ts.isStringLiteral(specifier) || (ts.isExportDeclaration(statement) ? statement.isTypeOnly : clause?.isTypeOnly)) continue;
    const target = resolveTestImport(file, specifier.text, exists);
    if (!target) continue;
    imports.add(target);
    if (clause?.name) names.set(clause.name.text, target);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) names.set(bindings.name.text, target);
    else if (bindings) for (const element of bindings.elements) if (!element.isTypeOnly) names.set(element.name.text, target);
  }
  return { source, imports: [...imports], names };
}

function unwrapped(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
  return node;
}
/** A function or class whose body runs only once it is called or constructed. */
function localCode(node: ts.Expression | undefined): LocalCode | undefined {
  const value = node && unwrapped(node);
  return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value)) ? value : undefined;
}
/** The module's own top-level functions and classes by name. */
function localDeclarations(source: ts.SourceFile): ReadonlyMap<string, LocalCode> {
  const found = new Map<string, LocalCode>();
  for (const statement of source.statements) {
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) found.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) for (const { name, initializer } of statement.declarationList.declarations) {
      const code = localCode(initializer);
      if (ts.isIdentifier(name) && code) found.set(name.text, code);
    }
  }
  return found;
}
/** A block, loop or `catch`, whose declarations only its own code sees. */
const isBlockScope = (node: ts.Node) => ts.isBlock(node) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
  || ts.isCatchClause(node) || ts.isCaseBlock(node) || ts.isModuleBlock(node);
/** `hidden` and the names a function or block scope declares itself, not in a scope inside it: they hide an import of the same name there. */
function hiddenIn(scope: ts.Node, hidden: ReadonlySet<string>): ReadonlySet<string> {
  const found = new Set(hidden);
  ts.forEachChild(scope, function visit(node: ts.Node) {
    if ((ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node)
      || ts.isClassDeclaration(node)) && node.name && ts.isIdentifier(node.name)) found.add(node.name.text);
    if (!ts.isFunctionLike(node) && !ts.isClassLike(node) && !isBlockScope(node)) ts.forEachChild(node, visit);
  });
  return found;
}

/**
 * Calls `read` for each name the module's code reads while it loads. It follows calls to the module's own top-level
 * functions and classes, functions called where they are written and callbacks of array methods. It doesn't follow
 * functions declared inside another function, the methods and getters of a local object or class, tagged templates, or a
 * callback given to any other function.
 */
function readsWhileLoading(source: ts.SourceFile, read: (name: ts.Identifier) => void): void {
  const locals = localDeclarations(source), ran = new Set<LocalCode>();
  function run(code: LocalCode, hidden: ReadonlySet<string>) {
    if (ran.has(code)) return;
    ran.add(code);
    if (ts.isClassLike(code)) {
      const base = code.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
      if (base && ts.isIdentifier(base)) runNamed(base, hidden);
      for (const member of code.members) {
        if (ts.isConstructorDeclaration(member)) run(member, hidden);
        else if (ts.isPropertyDeclaration(member) && !isStatic(member) && member.initializer) visit(member.initializer, hidden);
      }
      return;
    }
    const inner = hiddenIn(code, hidden);
    for (const parameter of code.parameters) visit(parameter, inner);
    if (code.body) visit(code.body, inner);
  }
  function runNamed(name: ts.Identifier, hidden: ReadonlySet<string>) {
    const code = hidden.has(name.text) ? undefined : locals.get(name.text);
    if (code) run(code, new Set());
  }
  function visitCall(node: ts.CallExpression | ts.NewExpression, hidden: ReadonlySet<string>) {
    const callee = unwrapped(node.expression), written = localCode(callee);
    if (written) run(written, hidden);
    else if (ts.isIdentifier(callee)) runNamed(callee, hidden);
    if (ts.isPropertyAccessExpression(callee) && callsBack.has(callee.name.text)) for (const argument of node.arguments ?? []) {
      const callback = localCode(argument);
      if (callback) run(callback, hidden);
      else if (ts.isIdentifier(argument)) runNamed(argument, hidden);
    }
  }
  function visit(node: ts.Node, hidden: ReadonlySet<string>): void {
    if (ts.isIdentifier(node)) { if (!hidden.has(node.text)) read(node); return; }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
      || ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) return;
    // `extends` and an instantiated function (`make<T>`) are the type nodes that hold a value.
    if (ts.isExpressionWithTypeArguments(node)) return visit(node.expression, hidden);
    if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword || ts.isTypeNode(node) || ts.isTypeParameterDeclaration(node)) return;
    if (ts.isClassLike(node)) {
      for (const decorator of ts.getDecorators(node) ?? []) visit(decorator, hidden);
      for (const clause of node.heritageClauses ?? []) visit(clause, hidden);
      for (const member of node.members) visitMember(member, hidden);
      return;
    }
    if (ts.isFunctionLike(node)) return visitMember(node, hidden);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) visitCall(node, hidden);
    // A name after a dot or before a colon is a property, not a variable.
    if (ts.isPropertyAccessExpression(node)) return visit(node.expression, hidden);
    if (ts.isPropertyAssignment(node) || ts.isEnumMember(node) || ts.isJsxAttribute(node)) {
      visitName(node.name, hidden);
      if (node.initializer) visit(node.initializer, hidden);
      return;
    }
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) {
      if (ts.isBindingElement(node) && node.propertyName) visitName(node.propertyName, hidden);
      if (!ts.isIdentifier(node.name)) visit(node.name, hidden);
      if (node.initializer) visit(node.initializer, hidden);
      return;
    }
    const inner = isBlockScope(node) ? hiddenIn(node, hidden) : hidden;
    ts.forEachChild(node, child => visit(child, inner));
  }
  function visitName(name: ts.Node | undefined, hidden: ReadonlySet<string>) {
    if (name && ts.isComputedPropertyName(name)) visit(name.expression, hidden);
  }
  /** What a function or class member runs where it is written: its computed name, its decorators and static code. */
  function visitMember(member: ts.Node, hidden: ReadonlySet<string>) {
    if (ts.canHaveDecorators(member)) for (const decorator of ts.getDecorators(member) ?? []) visit(decorator, hidden);
    if (ts.isClassElement(member) || ts.isObjectLiteralElement(member)) visitName(member.name, hidden);
    if (ts.isClassStaticBlockDeclaration(member)) visit(member.body, hidden);
    if (ts.isPropertyDeclaration(member) && isStatic(member) && member.initializer) visit(member.initializer, hidden);
  }
  visit(source, new Set());
}
const isStatic = (member: ts.PropertyDeclaration) => member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword) ?? false;

/** The shortest way from one module to another along imports, with both ends. */
function pathBetween(modules: ReadonlyMap<string, Module>, from: string, to: string): readonly string[] | undefined {
  const cameFrom = new Map<string, string | undefined>([[from, undefined]]);
  for (const file of cameFrom.keys()) {
    if (file === to) {
      const path: string[] = [];
      for (let step: string | undefined = file; step !== undefined; step = cameFrom.get(step)) path.unshift(step);
      return path;
    }
    for (const next of modules.get(file)?.imports ?? []) if (!cameFrom.has(next)) cameFrom.set(next, file);
  }
}

/**
 * Every value a module reads, while it loads, from a module that imports it back, directly or through others. Which of
 * the two loads first depends on where the loop is entered, so such a value can be unset. Imports used only once something
 * is called are fine, and so is passing one on with `export ... from`. A name re-exported by a module of the loop counts
 * wherever it is defined: the module that defines it may not have loaded either.
 */
export function loadTimeReads(files: readonly string[], read: (file: string) => string, exists: (file: string) => boolean): LoadTimeRead[] {
  const modules = new Map(files.map(file => [file, parseModule(file, read(file), exists)]));
  const found: LoadTimeRead[] = [];
  for (const [file, { source, names }] of modules) {
    const loops = new Map<string, readonly string[] | undefined>(), seen = new Set<string>();
    readsWhileLoading(source, identifier => {
      const name = identifier.text, target = names.get(name);
      if (!target || seen.has(name)) return;
      seen.add(name);
      if (!loops.has(target)) loops.set(target, pathBetween(modules, target, file));
      const back = loops.get(target);
      if (back) found.push({ file, name, loop: [file, ...back],
        line: source.getLineAndCharacterOfPosition(identifier.getStart(source)).line + 1 });
    });
  }
  return found;
}
