// SPDX-License-Identifier: AGPL-3.0-only
import { compile } from '@tailwindcss/node';
import { build } from 'esbuild';
import { copyFile, readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTimerScreenScript } from '../../areas/timers/screen.build.mjs';

/** Core public pages, feature modules (the website), the demo's public copy prompt and the gym's display and timer screens
 * share this stylesheet. */
export const publicPageRoots = [fileURLToPath(new URL('..', import.meta.url)), fileURLToPath(new URL('../../modules', import.meta.url)), fileURLToPath(new URL('../../demo', import.meta.url)),
  fileURLToPath(new URL('../../areas/displays', import.meta.url)), fileURLToPath(new URL('../../areas/timers', import.meta.url))];
/** The leaderboard's board styles, each drawn in its own file beside `leaderboard.page.ts`. */
const leaderboardBoards = ['podium', 'pips', 'week-grid', 'race', 'pulse'].map(style => `../../areas/displays/leaderboard.${style}.ts`);
/** The public files that render markup, `page.ts` and `*.page.ts` under public, modules, demo, displays and timers, so a class used in any
 * public page compiles. The staff invitation page, shared build label and the leaderboard's board styles are also explicit sources. Services,
 * jobs and notices are left out: their identifiers would otherwise match a utility and emit CSS.
 * @param {string | string[]} [roots] the directories to scan, `publicPageRoots` by default
 * @returns {Promise<string[]>} absolute paths, sorted */
export async function linkStyleSources(roots = publicPageRoots) {
  const found = await Promise.all([roots].flat().map(async root => (await readdir(root, { recursive: true }))
    .filter(file => /(^|[\\/])([^\\/]+\.)?page\.ts$/.test(file)).map(file => join(root, file))));
  return [...found.flat(), ...(roots === publicPageRoots ? ['../../areas/staff/profiles.accept.ts', '../../areas/health/build-label.ts', ...leaderboardBoards].map(file => fileURLToPath(new URL(file, import.meta.url))) : [])].sort();
}
/** Build with the web app's already-pinned Tailwind toolchain and shared tokens.
 * @param {string} destination
 * @param {string[]} [files] the source files to scan, `linkStyleSources()` by default */
export async function buildLinkStyles(destination, files) {
  const cssPath = fileURLToPath(new URL('../../../../web/src/app/styles.css', import.meta.url));
  const css = await readFile(cssPath, 'utf8');
  const compiler = await compile(css, { base: dirname(cssPath), onDependency() {} });
  const sources = await Promise.all((files ?? await linkStyleSources()).map(file => readFile(file, 'utf8')));
  // `&` keeps arbitrary variants such as `[&::-webkit-details-marker]:hidden` in one piece. `=` is read only inside a
  // `data-` attribute selector, such as `[data-list=a]`: anywhere else it would glue markup or code onto a class name.
  // Child selectors (`[&>*]`, `[&>li>a]`) compile to nothing.
  const candidates = sources.flatMap(source => source.match(/(?:\[data-[a-z]+=[A-Za-z0-9]+\]|[A-Za-z0-9_:!./%&[\]()-])+/g) ?? []);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, compiler.build(candidates));
}
/** The bundled brand fonts, copied beside the stylesheet for the app to serve.
 * @param {string} destination */
export async function copyBrandFonts(destination) {
  const source = fileURLToPath(new URL('../../assets/brand-fonts', import.meta.url)), target = join(destination, 'brand-fonts');
  await mkdir(target, { recursive: true });
  for (const file of (await readdir(source)).filter(name => name.endsWith('.woff2'))) await copyFile(join(source, file), join(target, file));
}
/** The shared public stylesheet, the brand fonts and the public pages' browser scripts: signed links' and the timer screen's.
 * @param {string} destination */
export async function buildLinkAssets(destination) {
  await buildLinkStyles(join(destination, 'links.css'));
  await copyBrandFonts(destination);
  await buildTimerScreenScript(destination);
  const result = await build({ stdin: { contents: 'import { linkBrowser } from "./browser.ts"; linkBrowser();',
    resolveDir: dirname(fileURLToPath(import.meta.url)), sourcefile: 'signed-link-client.ts' },
    bundle: true, write: false, platform: 'browser', format: 'iife', target: 'es2022', legalComments: 'eof' });
  const script = result.outputFiles[0];
  if (!script) throw new Error('Signed-link browser build produced no output');
  await writeFile(join(destination, 'links.js'), script.text);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildLinkAssets(resolve(process.argv[2] ?? 'apps/web/dist'));
}
