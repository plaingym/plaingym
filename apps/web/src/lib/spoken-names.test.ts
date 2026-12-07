// SPDX-License-Identifier: AGPL-3.0-only
// A control's spoken name (`aria-label`) must hold the words it shows, together and in order, so voice control finds it
// (WCAG 2.5.3, "label in name"). This reads the web app's source, pairs each control's spoken message with its visible
// one, and checks the pair in every maintained language pack.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// Tests run from the repository root.
const webRoot = 'apps/web/src';

type Catalog = Record<string, Record<string, string>>;
type Pack = { tag: string; maintained: boolean };
/** The choices one reading of an expression rests on: each condition's source and each key placeholder's value. */
type When = Record<string, string>;
type Part = { key: string; values: Record<string, Part[]> } | { text: string } | { data: string };
type Variant = { when: When; parts: Part[] };
type KeyVariant = { when: When; pieces: ({ text: string } | { hole: string })[] };
type Bindings = Map<string, { node: ts.Expression; bindings: Bindings }>;
type Pair = { file: string; line: number; spoken: Part[]; visible: Part[] };

/** Elements whose content is the name they show. A landmark or list with an `aria-label` shows no such name. */
const controlTags = new Set(['a', 'button', 'summary', 'Button', 'Link', 'CheckboxField']);
const controlRoles = new Set(['button', 'link', 'tab', 'menuitem']);
/** Visible messages that abbreviate a word: each of their words may be the start of the spoken one. */
const abbreviations = /^schedule\/schedule:day\dShort$/;
/** The class for screen readers only, unprefixed: `sm:sr-only` hides on some screens only. */
const srOnlyClass = /(?:^|\s)sr-only(?:$|\s)/;
/** Each equality operator, as the one it tests and whether it negates it. */
const equalities = new Map<ts.SyntaxKind, { as: string; negated: boolean }>([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, { as: '===', negated: false }],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, { as: '===', negated: true }],
  [ts.SyntaxKind.EqualsEqualsToken, { as: '==', negated: false }],
  [ts.SyntaxKind.ExclamationEqualsToken, { as: '==', negated: true }],
]);

function merge(left: When, right: When): When | null {
  for (const [name, value] of Object.entries(right)) if (name in left && left[name] !== value) return null;
  return { ...left, ...right };
}
function cross<A extends { when: When }, B extends { when: When }, R>(left: A[], right: B[], join: (a: A, b: B) => R) {
  return left.flatMap(a => right.flatMap(b => {
    const when = merge(a.when, b.when);
    return when ? [{ ...join(a, b), when }] : [];
  }));
}
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}
/**
 * The choice made where `node` holds or not, so that `x` and `!x`, or `===` and `!==`, are read as one condition. The `?`
 * keeps it apart from a key placeholder of the same source, whose value is text.
 */
function condition(node: ts.Expression, holds: boolean): When {
  node = unwrap(node);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken)
    return condition(node.operand, !holds);
  if (ts.isBinaryExpression(node)) {
    const equality = equalities.get(node.operatorToken.kind);
    if (equality) return { [`? ${node.left.getText()} ${equality.as} ${node.right.getText()}`]: holds !== equality.negated ? 'yes' : 'no' };
  }
  return { [`? ${node.getText()}`]: holds ? 'yes' : 'no' };
}
/** The text of a class list as far as it is written, with `\0` for each part known only at run time. */
function classText(node: ts.Expression): string {
  const value = unwrap(node);
  if (ts.isStringLiteralLike(value)) return value.text;
  if (ts.isTemplateExpression(value))
    return value.head.text + value.templateSpans.map(span => classText(span.expression) + span.literal.text).join('');
  return ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken
    ? classText(value.left) + classText(value.right) : '\0';
}
/** Whether an element has the screen-reader class whatever its `className` works out to. */
function alwaysSrOnly(node: ts.Node): boolean {
  if (ts.isJsxExpression(node)) return !!node.expression && alwaysSrOnly(node.expression);
  const value = unwrap(node as ts.Expression);
  if (srOnlyClass.test(classText(value))) return true;
  if (ts.isConditionalExpression(value)) return alwaysSrOnly(value.whenTrue) && alwaysSrOnly(value.whenFalse);
  // A class joiner such as `cn('sr-only', other)` keeps each plain argument.
  return ts.isCallExpression(value) && value.arguments.some(alwaysSrOnly);
}
/** Whether an `aria-hidden` is written as true: bare, the string or the literal. */
function literallyTrue(value: ts.JsxAttributeValue | undefined): boolean {
  if (!value) return true;
  const written = ts.isJsxExpression(value) ? value.expression && unwrap(value.expression) : value;
  return !!written && (written.kind === ts.SyntaxKind.TrueKeyword || (ts.isStringLiteral(written) && written.text === 'true'));
}
/** JSX text as it shows: a numeric character reference is its character, and a named one (a space or a symbol) no word. */
const shownText = (text: string) => text.replace(/&(?:#(\d+)|#x([\da-f]+)|\w+);/gi,
  (_, decimal: string | undefined, hex: string | undefined) =>
    decimal ? String.fromCodePoint(Number(decimal)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ' ');
/** Whether a declared name binds `wanted`, itself or inside a destructuring pattern. */
function binds(name: ts.BindingName, wanted: string): boolean {
  return ts.isIdentifier(name) ? name.text === wanted
    : name.elements.some(each => ts.isBindingElement(each) && binds(each.name, wanted));
}
/** Whether a function, `catch` or loop binds `name` for what it holds. */
function boundBy(node: ts.Node, name: string): boolean {
  if (ts.isFunctionLike(node)) return node.parameters.some(each => binds(each.name, name));
  if (ts.isCatchClause(node)) return !!node.variableDeclaration && binds(node.variableDeclaration.name, name);
  if (!ts.isForStatement(node) && !ts.isForOfStatement(node) && !ts.isForInStatement(node)) return false;
  const list = node.initializer;
  return !!list && ts.isVariableDeclarationList(list) && list.declarations.some(each => binds(each.name, name));
}
type Declared = ts.Expression | ts.FunctionDeclaration | 'translate' | undefined;
/** What a statement declares `name` as: a function or a variable's value. `null` when it doesn't declare it. */
function declaredBy(statement: ts.Statement, name: string): Declared | null {
  if (ts.isFunctionDeclaration(statement)) return statement.name?.text === name && statement.body ? statement : null;
  if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations)
    // A destructured name is bound here, to a value this can't read.
    if (binds(declaration.name, name)) return ts.isIdentifier(declaration.name) ? declaration.initializer : undefined;
  return null;
}
/** What a function returns, when returning is all it does. */
function soleReturn({ body }: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration): ts.Expression | undefined {
  if (!body || !ts.isBlock(body)) return body;
  const [only, ...rest] = body.statements;
  return only && !rest.length && ts.isReturnStatement(only) ? only.expression : undefined;
}

/** Reads the pairs of spoken and visible messages in `sources` (repository path to text). */
function readPairs(sources: ReadonlyMap<string, string>, english: Catalog): Pair[] {
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string) => {
    let tree = parsed.get(file);
    if (!tree) parsed.set(file, tree = ts.createSourceFile(file, sources.get(file)!, ts.ScriptTarget.Latest, true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
    return tree;
  };
  /**
   * What a name used at `from` was declared as: a function or variable in an enclosing block, or one imported from
   * another file. The nearest binding wins, so a parameter or destructured name that shadows one reads as unknown.
   */
  function declared(name: string, from: ts.Node): Declared {
    for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
      if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseOrDefaultClause(scope)) {
        for (const statement of scope.statements) {
          const found = declaredBy(statement, name);
          if (found !== null) return found;
        }
      } else if (boundBy(scope, name)) return undefined;
    }
    return imported(name, from.getSourceFile());
  }
  function imported(name: string, file: ts.SourceFile): Declared {
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const clause = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : statement.exportClause;
      if (!clause || !(ts.isNamedImports(clause) || ts.isNamedExports(clause))) continue;
      const element = clause.elements.find(each => each.name.text === name);
      const specifier = statement.moduleSpecifier;
      if (!element || !specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) continue;
      const original = (element.propertyName ?? element.name).text;
      const base = posix.join(posix.dirname(file.fileName), specifier.text).replace(/\.js$/, '');
      if (original === 't' && base.endsWith('/lib/i18n')) return 'translate';
      const target = [base + '.ts', base + '.tsx'].find(path => sources.has(path));
      if (!target) return undefined;
      const tree = parse(target);
      for (const each of tree.statements) {
        const found = declaredBy(each, original);
        if (found !== null) return found;
      }
      return imported(original, tree);
    }
    return undefined;
  }
  /** The text a `const` holds, when it is written as one that can name a message. */
  function constant(name: ts.Identifier): ts.Expression | undefined {
    const value = declared(name.text, name);
    if (!value || value === 'translate' || ts.isFunctionDeclaration(value)) return undefined;
    if (!ts.isVariableDeclaration(value.parent) || !(value.parent.parent.flags & ts.NodeFlags.Const)) return undefined;
    const text = unwrap(value);
    return ts.isStringLiteralLike(text) || ts.isTemplateExpression(text) || ts.isConditionalExpression(text)
      || (ts.isBinaryExpression(text) && text.operatorToken.kind === ts.SyntaxKind.PlusToken) ? text : undefined;
  }
  /** The ways a message key can read: literal text with a placeholder for each part known only at run time. */
  function keys(node: ts.Expression, bindings: Bindings): KeyVariant[] {
    node = unwrap(node);
    if (ts.isStringLiteralLike(node)) return [{ when: {}, pieces: [{ text: node.text }] }];
    if (ts.isIdentifier(node)) {
      const bound = bindings.get(node.text);
      if (bound) return keys(bound.node, bound.bindings);
      const held = constant(node);
      if (held) return keys(held, new Map());
    }
    if (ts.isConditionalExpression(node)) {
      const test = node.condition;
      return [[node.whenTrue, true] as const, [node.whenFalse, false] as const].flatMap(([branch, holds]) =>
        keys(branch, bindings).flatMap(variant => {
          const when = merge(variant.when, condition(test, holds));
          return when ? [{ ...variant, when }] : [];
        }));
    }
    const append = (left: KeyVariant[], right: KeyVariant[]) =>
      cross(left, right, (a, b) => ({ pieces: [...a.pieces, ...b.pieces] }));
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
      return append(keys(node.left, bindings), keys(node.right, bindings));
    if (ts.isTemplateExpression(node)) return node.templateSpans.reduce(
      (read, span) => append(append(read, keys(span.expression, bindings)), [{ when: {}, pieces: [{ text: span.literal.text }] }]),
      [{ when: {}, pieces: [{ text: node.head.text }] }] as KeyVariant[]);
    return [{ when: {}, pieces: [{ hole: node.getText() }] }];
  }
  /** The English keys a key reading can name; each placeholder's value joins the choices it rests on. */
  function matching({ when, pieces }: KeyVariant, nested: boolean): { when: When; key: string }[] {
    const whole = pieces.map(piece => 'text' in piece ? piece.text : '\0').join('');
    const colon = whole.indexOf(':');
    const messages = english[whole.slice(0, colon)];
    if (colon < 0 || !messages) return [];
    const namespace = whole.slice(0, colon), name = whole.slice(colon + 1);
    const holes = pieces.flatMap(piece => 'hole' in piece ? [piece.hole] : []);
    // A message with a count may exist only as its plural forms.
    if (!holes.length) return name in messages || `${name}_other` in messages ? [{ when, key: whole }] : [];
    // A key wholly unknown inside another message's value (a looked-up name) stays a value.
    if (nested && name === '\0') return [];
    const pattern = new RegExp('^' + name.split('\0').map(text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*?)') + '$');
    return Object.keys(messages).flatMap(key => {
      const found = pattern.exec(key);
      if (!found) return [];
      const chosen = holes.reduce<When | null>((all, hole, index) => all && merge(all, { [hole]: found[index + 1]! }), when);
      return chosen ? [{ when: chosen, key: `${namespace}:${key}` }] : [];
    });
  }
  function translation(call: ts.CallExpression, bindings: Bindings, nested: boolean): Variant[] | null {
    if (!ts.isIdentifier(call.expression) || !call.arguments[0]) return null;
    const helper = declared(call.expression.text, call);
    let key: ts.Expression = call.arguments[0], scope = bindings;
    if (helper !== 'translate') {
      // A helper such as `(key, values) => t('area/part:' + key, values)`, as an arrow or a function that only returns.
      if (!helper || !(ts.isArrowFunction(helper) || ts.isFunctionExpression(helper) || ts.isFunctionDeclaration(helper))) return null;
      const returned = soleReturn(helper);
      if (!returned) return null;
      const body = unwrap(returned), parameter = helper.parameters[0]?.name;
      if (!ts.isCallExpression(body) || !ts.isIdentifier(body.expression) || !body.arguments[0] || !parameter
        || !ts.isIdentifier(parameter) || declared(body.expression.text, body) !== 'translate') return null;
      scope = new Map([[parameter.text, { node: key, bindings }]]);
      key = body.arguments[0];
    }
    const found = keys(key, scope).flatMap(variant => matching(variant, nested));
    if (!found.length) return null;
    let values: { when: When; values: Record<string, Part[]> }[] = [{ when: {}, values: {} }];
    const object = call.arguments[1];
    if (object && ts.isObjectLiteralExpression(object)) for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) continue;
      const value = ts.isPropertyAssignment(property) ? property.initializer : property.name as ts.Identifier;
      values = cross(values, read(value, bindings, true), (all, one) =>
        ({ values: { ...all.values, [property.name.getText()]: one.parts } }));
    }
    return cross(found, values, (message, filled) => ({ parts: [{ key: message.key, values: filled.values }] }));
  }
  const nothing: Variant[] = [{ when: {}, parts: [] }];
  /** The ways an expression or element can read, as messages, literal text and run-time values. */
  function read(node: ts.Node, bindings: Bindings, nested = false): Variant[] {
    if (ts.isJsxText(node)) return [{ when: {}, parts: [{ text: shownText(node.text) }] }];
    if (ts.isJsxExpression(node)) return node.expression ? read(node.expression, bindings, nested) : nothing;
    if (ts.isJsxSelfClosingElement(node)) return nothing;
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      if (ts.isJsxElement(node) && unseen(node.openingElement)) return nothing;
      return sequence(node.children.map(child => read(child, bindings, nested)));
    }
    const expression = unwrap(node as ts.Expression);
    if (ts.isStringLiteralLike(expression)) return [{ when: {}, parts: [{ text: expression.text }] }];
    if (expression.kind === ts.SyntaxKind.NullKeyword || expression.kind === ts.SyntaxKind.FalseKeyword) return nothing;
    const choose = (test: ts.Expression, branches: (readonly [Variant[], boolean])[]) =>
      branches.flatMap(([variants, holds]) => variants.flatMap(variant => {
        const when = merge(variant.when, condition(test, holds));
        return when ? [{ ...variant, when }] : [];
      }));
    if (ts.isConditionalExpression(expression)) return choose(expression.condition, [
      [read(expression.whenTrue, bindings, nested), true], [read(expression.whenFalse, bindings, nested), false]]);
    if (ts.isBinaryExpression(expression)) {
      if (expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
        return choose(expression.left, [[read(expression.right, bindings, nested), true], [nothing, false]]);
      if (expression.operatorToken.kind === ts.SyntaxKind.PlusToken)
        return sequence([read(expression.left, bindings, nested), read(expression.right, bindings, nested)]);
      // A fallback shows either side.
      if (expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || expression.operatorToken.kind === ts.SyntaxKind.BarBarToken)
        return choose(expression.left, [
          [read(expression.left, bindings, nested), true], [read(expression.right, bindings, nested), false]]);
    }
    if (ts.isTemplateExpression(expression)) return sequence([
      [{ when: {}, parts: [{ text: expression.head.text }] }],
      ...expression.templateSpans.flatMap(span =>
        [read(span.expression, bindings, nested), [{ when: {}, parts: [{ text: span.literal.text }] }]]),
    ]);
    if (ts.isCallExpression(expression)) {
      const message = translation(expression, bindings, nested);
      if (message) return message;
    }
    if (ts.isIdentifier(expression)) {
      const value = declared(expression.text, expression);
      if (value && value !== 'translate' && !ts.isFunctionDeclaration(value)) {
        const variants = read(value, bindings, nested);
        if (variants.some(variant => variant.parts.some(part => 'key' in part))) return variants;
      }
    }
    return [{ when: {}, parts: [{ data: expression.getText() }] }];
  }
  function sequence(list: Variant[][]): Variant[] {
    return list.reduce((all, next) => cross(all, next, (a, b) => ({ parts: [...a.parts, ...b.parts] })), nothing);
  }
  function attribute(element: ts.JsxOpeningLikeElement, name: string) {
    return element.attributes.properties.find((each): each is ts.JsxAttribute =>
      ts.isJsxAttribute(each) && each.name.getText() === name)?.initializer;
  }
  function attributeText(element: ts.JsxOpeningLikeElement, name: string) {
    const value = attribute(element, name);
    return value && ts.isStringLiteral(value) ? value.text : value?.getText();
  }
  /** Content the screen never shows: a decoration hidden from the spoken name, or text for screen readers only. */
  function unseen(element: ts.JsxOpeningElement) {
    const hidden = element.attributes.properties.some(each => ts.isJsxAttribute(each) && each.name.getText() === 'aria-hidden'
      && literallyTrue(each.initializer));
    const classes = attribute(element, 'className');
    return hidden || (!!classes && alwaysSrOnly(classes) && !classes.getText().includes('not-sr-only'));
  }
  const pairs: Pair[] = [];
  const hasMessage = (parts: Part[]) => parts.some(part => 'key' in part);
  for (const file of sources.keys()) {
    if (!file.endsWith('.tsx')) continue;
    const tree = parse(file);
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const name = attribute(node, 'aria-label');
        if (name && (controlTags.has(node.tagName.getText()) || controlRoles.has(attributeText(node, 'role') ?? ''))) {
          const label = attribute(node, 'label');
          const shown = sequence([
            ...(label ? [read(label, new Map())] : []),
            ...(ts.isJsxOpeningElement(node) ? node.parent.children.map(child => read(child, new Map())) : []),
          ]);
          const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          for (const both of cross(read(name, new Map()), shown.map(each => ({ when: each.when, shown: each.parts })),
            (spoken, visible) => ({ spoken: spoken.parts, visible: visible.shown })))
            if (hasMessage(both.spoken) && hasMessage(both.visible))
              pairs.push({ file, line, spoken: both.spoken, visible: both.visible });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return pairs;
}

/** The words of a reading in one language: a message's own, and one for each value known only at run time. */
function reader(message: (key: string, counted: boolean) => string): (part: Part) => string[] {
  const split = (text: string) => text.toLowerCase().match(/\{[^{}]*\}|[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const value = (source: string) => `{${source.replace(/[{}]/g, '').toLowerCase()}}`;
  const fill = (part: Part): string[] => {
    if ('text' in part) return split(part.text);
    if ('data' in part) return [value(part.data)];
    return message(part.key, 'count' in part.values).split(/(\{\w+\})/).flatMap(piece => {
      const placeholder = /^\{(\w+)\}$/.exec(piece)?.[1];
      if (!placeholder) return split(piece);
      return part.values[placeholder]?.flatMap(fill) ?? [value(placeholder)];
    });
  };
  return fill;
}
/** The runs of visible words that must each be spoken together: a value shown between them starts the next run. */
function shownRuns(parts: Part[], read: (part: Part) => string[]): string[][] {
  const runs: string[][] = [[]];
  for (const part of parts) {
    if ('data' in part) runs.push([]);
    else runs.at(-1)!.push(...read(part));
  }
  return runs.filter(run => run.length);
}
const keysOf = (parts: Part[]) => parts.flatMap(part => 'key' in part ? [part.key] : []);

/** Each control whose spoken name lacks its visible words in a maintained pack, naming the file, pack and keys. */
function faults(pairs: Pair[], packs: Pack[], catalogs: (tag: string) => Catalog): string[] {
  const english = catalogs('en');
  const found = packs.filter(pack => pack.maintained).flatMap(({ tag }) => {
    const catalog = catalogs(tag);
    // The form the translator shows for a count in `category`: the pack's own forms first, then English's.
    const message = (category: string) => (key: string, counted: boolean) => {
      const [namespace, name] = key.split(':') as [string, string];
      const forms = counted ? [`${name}_${category}`, `${name}_other`, name] : [name, `${name}_other`];
      return [catalog, english].flatMap(from => forms.map(form => from[namespace]?.[form]))
        .find(text => text !== undefined)!;
    };
    const categories = new Intl.PluralRules(tag).resolvedOptions().pluralCategories;
    return pairs.flatMap(pair => categories.flatMap(category => {
      const read = reader(message(category)), spoken = pair.spoken.flatMap(read);
      const abbreviated = keysOf(pair.visible).some(key => abbreviations.test(key));
      const same = (said: string | undefined, shown: string) => said === shown || (abbreviated && !!said?.startsWith(shown));
      let from = 0;
      const held = shownRuns(pair.visible, read).every(run => {
        for (let start = from; start + run.length <= spoken.length; start++)
          if (run.every((word, index) => same(spoken[start + index], word))) { from = start + run.length; return true; }
        return false;
      });
      return held ? [] : [`${pair.file}:${pair.line} ${tag}: spoken ${keysOf(pair.spoken).join(' + ')} `
        + `lacks the words of visible ${keysOf(pair.visible).join(' + ')}`];
    }));
  });
  return [...new Set(found)];
}

function files(directory: string, wanted: RegExp): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path, wanted) : wanted.test(entry.name) ? [path] : [];
  });
}
const slashed = (path: string) => path.split(sep).join('/');
function catalog(tag: string): Catalog {
  const folder = join('locales', tag);
  if (!existsSync(folder)) throw new Error(`No language folder: ${folder}`);
  return Object.fromEntries(files(folder, /\.json$/).map(path =>
    [slashed(relative(folder, path)).slice(0, -5), JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>]));
}

describe('spoken names', () => {
  const sources = new Map(files(webRoot, /\.tsx?$/).filter(path => !/\.test\./.test(path))
    .map(path => [slashed(path), readFileSync(path, 'utf8')]));
  const pairs = readPairs(sources, catalog('en'));
  const { languages } = JSON.parse(readFileSync('locales/languages.json', 'utf8')) as { languages: Pack[] };

  it('pairs the controls the app names, through each way it writes a message', () => {
    const read = new Set(pairs.map(pair => `${keysOf(pair.spoken).join('+')} > ${keysOf(pair.visible).join('+')}`));
    for (const pair of [
      // A local helper, an imported one, and `t` itself.
      'attendance/attendance:undoNamed > attendance/attendance:undo',
      'leads/screens:bookFor > leads/screens:book',
      'kiosk/devices:revokeNamed > kiosk/devices:revoke',
      // Conditions, built keys, a message held in a constant, joined text and a `label` property.
      'attendance/attendance:checkedNamed > attendance/attendance:checked',
      'portal/schedule:leaveNamed > portal/schedule:leaveWaitlist',
      'demo/demo:coach > demo/demo:coachLabel',
      'settings/go-live:toggleNamed > settings/go-live:turnOn',
      'ranks/ranks:remove+ranks/ranks:subRank > ranks/ranks:remove',
      'schedule/schedule:day1 > schedule/schedule:day1Short',
    ]) expect(read).toContain(pair);
    expect(read).not.toContain('attendance/attendance:checkedNamed > attendance/attendance:checkIn');
  });

  it('holds the visible words, together and in order, in every maintained pack', () => {
    expect(faults(pairs, languages, catalog)).toEqual([]);
  });

  const fixture = new Map([
    ['apps/web/src/lib/i18n.ts', 'export const t = (key: string) => key;'],
    ['apps/web/src/features/demo/text.ts', `import { t } from '../../lib/i18n.js';
      export const text = (key: string, values?: object) => t('a/b:' + key, values);`],
    ['apps/web/src/features/demo/page.tsx', `import { text as say } from './text.js';
      export const Page = ({ name }) => <section aria-label={say('named', { name })}>
        <Button aria-label={say('named', { name })}><span aria-hidden="true">x</span>{say('cancel')}</Button>
        <Button aria-label={say('named', { name })}>{name}</Button>
      </section>;`],
  ]);
  const message = (named: string, cancel = 'Cancel booking'): Catalog => ({ 'a/b': { named, cancel } });
  const check = (spoken: string, maintained = true) => {
    const catalogs: Record<string, Catalog> = { en: message('Cancel booking for {name}'), xx: message(spoken) };
    return faults(readPairs(fixture, catalogs.en!), [{ tag: 'en', maintained: true }, { tag: 'xx', maintained }],
      tag => catalogs[tag]!);
  };
  const fault = 'apps/web/src/features/demo/page.tsx:3 xx: spoken a/b:named lacks the words of visible a/b:cancel';

  it.each([
    ['drops a visible word', 'Cancel for {name}'],
    ['splits the visible words', 'Cancel the booking for {name}'],
    ['reorders the visible words', 'Booking cancel for {name}'],
    ['holds only part of a word', 'Cancel bookings for {name}'],
  ])('fails, naming the file and keys, when the spoken name %s', (_, spoken) => {
    expect(check(spoken)).toEqual([fault]);
  });
  it('allows other words around the visible ones, and a different capital', () => {
    expect(check('Please cancel booking for {name}')).toEqual([]);
  });
  it('does not read the words on either side of a spoken value as together', () => {
    const page = new Map(fixture).set('apps/web/src/features/demo/page.tsx', `import { text as say } from './text.js';
      export const Page = ({ name }) => <button aria-label={say('named') + name + say('rest')}>{say('cancel')}</button>;`);
    const english: Catalog = { 'a/b': { named: 'Cancel', rest: 'booking', cancel: 'Cancel booking' } };
    expect(faults(readPairs(page, english), [{ tag: 'en', maintained: true }], () => english)).toHaveLength(1);
  });
  it('checks a message with a count in its plural forms, and either side of a fallback', () => {
    const page = new Map(fixture).set('apps/web/src/features/demo/page.tsx', `import { text as say } from './text.js';
      export const Page = ({ count, own }) => <>
        <button aria-label={say('items', { count })}>{say('cancel')}</button>
        <button aria-label={say('named')}>{own ?? say('cancel')}</button>
      </>;`);
    const english: Catalog = {
      'a/b': { items_one: 'Cancel booking', items_other: 'Remove {count}', named: 'Remove', cancel: 'Cancel booking' },
    };
    expect(faults(readPairs(page, english), [{ tag: 'en', maintained: true }], () => english)).toEqual([
      'apps/web/src/features/demo/page.tsx:3 en: spoken a/b:items lacks the words of visible a/b:cancel',
      'apps/web/src/features/demo/page.tsx:4 en: spoken a/b:named lacks the words of visible a/b:cancel',
    ]);
  });
  it('leaves a pack that is not maintained unchecked', () => {
    expect(check('Booking for {name}', false)).toEqual([]);
  });

  /** The faults of a page, read in English alone. Its first line imports the helper `say` and `t`. */
  const faultsOf = (code: string) => {
    const english: Catalog = { 'a/b': {
      named: 'Remove', cancel: 'Cancel booking', later: 'Cancel booking now', other: 'Keep', show: 'Show details', hide: 'Hide details',
    } };
    const page = new Map(fixture)
      .set('apps/web/src/features/demo/more.ts', `import { t } from '../../lib/i18n.js';
        export function more(key: string) { return t('a/b:' + key); }`)
      .set('apps/web/src/features/demo/page.tsx', `import { text as say } from './text.js'; import { t } from '../../lib/i18n.js';\n`
        + code);
    return faults(readPairs(page, english), [{ tag: 'en', maintained: true }], () => english);
  };
  const lacks = (line: number) =>
    `apps/web/src/features/demo/page.tsx:${line} en: spoken a/b:named lacks the words of visible a/b:cancel`;

  it('follows a helper written as a function, or as an arrow with a body, that only returns', () => {
    expect(faultsOf(`import { more } from './more.js';
      function local(key: string) { return t('a/b:' + key); }
      const arrow = (key: string) => { return t('a/b:' + key); };
      export const Page = () => <>
        <button aria-label={more('named')}>{more('cancel')}</button>
        <button aria-label={local('named')}>{local('cancel')}</button>
        <button aria-label={arrow('named')}>{arrow('cancel')}</button>
      </>;`)).toEqual([lacks(6), lacks(7), lacks(8)]);
  });
  it('hides content only for a literal aria-hidden or an sr-only class it always has', () => {
    expect(faultsOf(`export const Page = ({ compact }) => <>
        <button aria-label={say('named')}><span aria-hidden={compact}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span className={compact ? 'sr-only' : 'font-bold'}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span className={cn('font-bold', compact && 'sr-only')}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span aria-hidden={true}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span aria-hidden>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span className={cn('sr-only', compact && 'font-bold')}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span className={\`sr-only \${compact}\`}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span className={compact ? 'sr-only' : 'sr-only p-1'}>{say('cancel')}</span></button>
      </>;`)).toEqual([lacks(3), lacks(4), lacks(5)]);
  });
  it('follows a message key held in a constant', () => {
    expect(faultsOf(`const key = 'cancel', whole = 'a/b:cancel';
      export const Page = () => <>
        <button aria-label={say('later')}>{say(key)}</button>
        <button aria-label={say('named')}>{t(whole)}</button>
      </>;`)).toEqual([lacks(5)]);
  });
  it('reads a condition and its negation as one choice', () => {
    expect(faultsOf(`export const Page = ({ open, kind }) => <>
        <button aria-label={open ? say('hide') : say('show')}>{!open ? say('show') : say('hide')}</button>
        <button aria-label={kind === 'a' ? say('hide') : say('show')}>{kind !== 'a' ? say('show') : say('hide')}</button>
        <button aria-label={say(open ? 'hide' : 'show')}>{!open && say('show')}{!!open && say('hide')}</button>
      </>;`)).toEqual([]);
  });
  it('keeps a condition apart from the same name used in a message key', () => {
    expect(faultsOf(`export const Page = ({ status }) => <>
        <button aria-label={!status ? say('named') : say('cancel')}>{t('a/b:canc' + status)}</button>
        <button aria-label={status ? say('cancel') : say('named')}>{t('a/b:canc' + status)}</button>
      </>;`)).toEqual([lacks(3), lacks(4)]);
  });
  it('reads a class joined to a run-time or written prefix as that whole class', () => {
    expect(faultsOf(`export const Page = ({ prefix }) => <>
        <button aria-label={say('named')}><span className={\`\${prefix}sr-only\`}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span className={'sm:' + 'sr-only'}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span className={\`\${prefix} sr-only\`}>{say('cancel')}</span></button>
        <button aria-label={say('named')}><span className={'sr-only ' + prefix}>{say('cancel')}</span></button>
      </>;`)).toEqual([lacks(3), lacks(4)]);
  });
  it('does not take a parameter or destructured name for the constant it shadows', () => {
    expect(faultsOf(`const label = say('other');
      export const Page = ({ label }) => <button aria-label={say('named')}>{label}</button>;
      export const Row = (props) => { const { label } = props; return <button aria-label={say('named')}>{label}</button>; };
      export const List = ({ rows }) => rows.map(([label]) => <button aria-label={say('named')}>{label}</button>);
      export function Each({ rows }) { for (const label of rows) return <button aria-label={say('named')}>{label}</button>; }`))
      .toEqual([]);
  });
  it('reads a character reference in JSX text as its character, or as no word', () => {
    expect(faultsOf(`export const Page = () => <>
        <button aria-label={say('cancel')}>{say('cancel')}&nbsp;&rarr;</button>
        <button aria-label={say('cancel')}>&times; {say('cancel')} &#8594;&#x2192;</button>
        <button aria-label={say('later')}>{say('cancel')} &#110;&#111;&#x77;</button>
      </>;`)).toEqual([]);
  });
});
