// SPDX-License-Identifier: AGPL-3.0-only
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Billing's follow-up state lives in `billing_transition_effects`; their audit rows are history only. Server code may
 * name a `billing.transition.effect.*` action only to declare it, import it, write it with `audit(...)` or name a log
 * event with `logError(...)`. Any other use (a `recorded(...)` lookup, an `eq`/`inArray` on an action column, raw SQL,
 * or a value passed on to one of those) counts as a read, so the check fails closed. Only the catch-up of what an
 * earlier release recorded reads them.
 */
const catchup = 'areas/billing/transitions/effects.catchup.ts';
const prefix = 'billing.transition.effect.';
const allowedCallees = new Set(['audit', 'logError']);

const escaped = prefix.replaceAll('.', '\\.');
/** A line declaring an action constant: `[export] const name = 'billing.transition.effect.…'`. */
const declaration = new RegExp(String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*['"\`]` + escaped);
/**
 * `source` with its comments blanked. TypeScript's parser finds them, so a quote in a regex literal or in JSX text starts
 * no string, and a `//` inside a string or JSX text starts no comment. `file`'s extension says whether it holds JSX.
 */
function uncommented(source: string, file = 'source.ts'): string {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const comments = new Map<number, number>();
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) return;
    const children = node.getChildren(tree).filter(child => child.kind !== ts.SyntaxKind.JSDoc);
    if (children.length) return children.forEach(visit);
    // A token's comments precede it: those on the previous token's line, then those on later lines.
    for (const { pos, end } of [...ts.getTrailingCommentRanges(source, node.pos) ?? [], ...ts.getLeadingCommentRanges(source, node.pos) ?? []])
      comments.set(pos, end);
  };
  visit(tree);
  let code = '', done = 0;
  for (const [pos, end] of [...comments].sort(([a], [b]) => a - b)) {
    code += source.slice(done, pos) + source.slice(pos, end).replace(/[^\n]/g, ' ');
    done = end;
  }
  return code + source.slice(done);
}
/** Drops comments, and import or re-export statements, which only name actions. */
const scannable = (source: string, file?: string) =>
  uncommented(source, file).replace(/^\s*(?:import|export)\s[^;]*?\bfrom\s*['"][^'"]*['"];?/gm, '');
/** The braces of an `import` or `export`, where `a as b` renames a binding; elsewhere it's a cast. */
const bindingList = /\b(?:import|export)\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^{}]*)\}/g;

/** The names bound to an effect action in these sources, including import and export aliases. `files` names each source. */
function actionNames(sources: string[], files: string[] = []): Set<string> {
  const names = new Set<string>();
  for (const source of sources) for (const line of source.split('\n')) {
    const name = declaration.exec(line)?.[1];
    if (name) names.add(name);
  }
  const aliases = sources.flatMap((source, index) => [...uncommented(source, files[index]).matchAll(bindingList)]
    .flatMap(list => [...list[1]!.matchAll(/\b(\w+)\s+as\s+(\w+)\b/g)]));
  let size = -1;
  while (size !== names.size) {
    size = names.size;
    for (const match of aliases) if (names.has(match[1]!)) names.add(match[2]!);
  }
  return names;
}

/** The callee of the innermost call whose argument list holds `index`, or null outside any call in the statement. */
function enclosingCallee(source: string, index: number): string | null {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const char = source[i];
    if (char === ')') depth++;
    else if (char === '(') {
      if (depth === 0) return /([\w$]+)\s*$/.exec(source.slice(0, i))?.[1] ?? null;
      depth--;
    } else if (char === ';' && depth === 0) return null;
  }
  return null;
}

/** Each use of an effect action in `source` that isn't a declaration, an import, an audit write or a log event name. */
function effectAuditReads(source: string, names: Set<string>, file?: string): string[] {
  const pattern = new RegExp([escaped, ...[...names].map(name => String.raw`\b${name}\b`)].join('|'), 'g');
  // Most files name no action, so they need no second parse.
  if (source.search(pattern) === -1) return [];
  const code = scannable(source, file), reads: string[] = [];
  for (const match of code.matchAll(pattern)) {
    const start = code.lastIndexOf('\n', match.index) + 1, end = code.indexOf('\n', match.index);
    const line = code.slice(start, end === -1 ? undefined : end);
    if (declaration.test(line)) continue;
    const callee = enclosingCallee(code, match.index);
    if (callee && allowedCallees.has(callee)) continue;
    reads.push(line.trim());
  }
  return reads;
}

describe('effect audit reads', () => {
  const names = new Set(['effectDismissed', 'effectStaffRetried', 'dismissal']);
  it.each([
    'await recorded(tx, effectDismissed, effectId);',
    'tx.select().from(auditEvents).where(eq(auditEvents.action, effectStaffRetried));',
    "tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.transition.effect.retried'));",
    'tx.select().from(auditEvents).where(inArray(auditEvents.action, [effectDismissed, effectStaffRetried]));',
    "await tx.execute(sql`select 1 from audit_events where action = 'billing.transition.effect.recovery_exhausted'`);",
    'const action = effectDismissed;',
    'if (await recorded(tx, dismissal, id)) return;',
    'await recorded(tx,\n  effectDismissed,\n  id);',
    "const note = 'see // the history'; await recorded(tx, effectDismissed, id);",
    'const note = "a /* b"; await recorded(tx, effectDismissed, id); /* end */',
    'const url = `${origin} //help`; await recorded(tx, effectDismissed, id);',
    String.raw`const slashes = /\/\//; await recorded(tx, effectDismissed, id);`,
    "const quote = /'/; const url = 'https://help.invalid'; await recorded(tx, effectDismissed, id);",
  ])('detects a read: %s', source => { expect(effectAuditReads(source, names)).not.toEqual([]); });
  it('detects a read after an apostrophe in JSX text', () => {
    const source = "const row = <p>Don't: {link('https://help.invalid')} {recorded(tx, effectDismissed, id)}</p>;";
    expect(effectAuditReads(source, names, 'row.tsx')).not.toEqual([]);
  });
  it.each([
    "export const effectDismissed = 'billing.transition.effect.dismissed';",
    "import { effectDismissed, effectStaffRetried } from './effects.js';",
    "import { effectDismissed as dismissal } from './effects.js';",
    "import {\n  effectDismissed,\n  effectStaffRetried,\n} from './effects.js';",
    "await audit(tx, context, clock, effectDismissed, 'invoice_effect', effectId, { invoiceId, reason: 'handled_by_hand' });",
    "logError('billing.transition.effect.recovery_failed', { gymId, effectId }, error);",
    '// Reads billing.transition.effect.dismissed as history only.',
    "const a = 1; // don't recorded(tx, effectDismissed, id)\n/* nor 'recorded(tx, effectDismissed)' */",
  ])('allows a declaration, an import, an audit write or a log event: %s', source => {
    expect(effectAuditReads(source, names)).toEqual([]);
  });
  it('follows import aliases of the declared actions', () => {
    const sources = ["export const effectDismissed = 'billing.transition.effect.dismissed';",
      "import { effectDismissed as gone } from './effects.js';\nawait recorded(tx, gone, id);"];
    expect([...actionNames(sources)].sort()).toEqual(['effectDismissed', 'gone']);
    expect(effectAuditReads(sources[1]!, actionNames(sources))).toEqual(['await recorded(tx, gone, id);']);
  });
  it('takes aliases from export braces too, and none from a cast', () => {
    const sources = ["export const effectDismissed = 'billing.transition.effect.dismissed';",
      "export { effectDismissed as gone } from './effects.js';",
      "await audit(tx, context, clock, effectDismissed as string, 'invoice_effect', id, {});\nconst close = (id: string) => id;"];
    const known = actionNames(sources);
    expect([...known].sort()).toEqual(['effectDismissed', 'gone']);
    expect(effectAuditReads(sources[2]!, known)).toEqual([]);
  });
  it('finds no server code outside tests and the catch-up that reads effect audit rows', () => {
    const root = new URL('../../../', import.meta.url);
    const files = globSync('**/*.{ts,tsx}', { cwd: fileURLToPath(root) }).map(file => file.replaceAll('\\', '/'))
      .filter(file => !/\.(?:test|spec)\.|\.test-helper\.|(?:^|\/)testing\//.test(file));
    const sources = new Map(files.map(file => [file, readFileSync(new URL(file, root), 'utf8')]));
    const known = actionNames([...sources.values()], [...sources.keys()]);
    expect([...known].sort()).toEqual(expect.arrayContaining(['effectDismissed', 'effectStaffRetried']));
    const reads = [...sources].flatMap(([file, source]) => effectAuditReads(source, known, file).map(line => ({ file, line })));
    expect(reads.filter(read => read.file !== catchup)).toEqual([]);
    expect(reads.some(read => read.file === catchup)).toBe(true);
  });
});
