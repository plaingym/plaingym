// SPDX-License-Identifier: AGPL-3.0-only
import { createRequire } from 'node:module';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, dirname } from 'node:path';
import { checkLanguageFolders, loadLocale } from '../locales/loader.ts';
import { languagePacks } from '../packages/shared/src/languages.ts';
import { generateApiSource } from './generate-api.mjs';
import { buildInfo } from './release/version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const webRoot = join(root, 'apps/web');
const webRequire = createRequire(join(webRoot, 'package.json'));
const serverRequire = createRequire(join(root, 'apps/server/package.json'));
const generatorManifest = webRequire.resolve('@tanstack/router-generator/package.json');
const generatorPackage = JSON.parse(await readFile(generatorManifest, 'utf8'));
const { Generator, getConfig } = await import(
  pathToFileURL(join(dirname(generatorManifest), generatorPackage.module)).href
);
const { OpenAPIHono } = await import(pathToFileURL(serverRequire.resolve('@hono/zod-openapi')).href);
const header = '// SPDX-License-Identifier: AGPL-3.0-only';

/** @param {string} path @param {string} contents */
async function writeChanged(path, contents) {
  let previous;
  try {
    previous = await readFile(path, 'utf8');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  if (previous === contents) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

await new Generator({
  root: webRoot,
  config: getConfig(
    {
      target: 'react',
      routesDirectory: join(webRoot, 'src/routes'),
      generatedRouteTree: join(webRoot, 'src/routeTree.gen.ts'),
      tmpDir: join(webRoot, 'dist/.tanstack'),
      routeTreeFileHeader: [header, '// @ts-nocheck'],
      quoteStyle: 'single',
      semicolons: true,
      routeFileIgnorePattern: '\\.test\\.tsx?$',
      disableLogging: true,
    },
    webRoot,
  ),
}).run();

// One catalog per language that locales/languages.json lists, from its folder: a folder the list doesn't name, or a
// listed language with no folder, fails here. Each language is its own module, so the web app bundles English and loads
// the one other language it shows as its own chunk (locale-chunks.gen.ts); the server takes them all (locales.gen.ts).
const localeRoot = join(root, 'locales');
checkLanguageFolders(languagePacks, (await readdir(localeRoot, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort());
/** @type {Record<string, unknown>} */
const localeFiles = {};
for (const { tag } of languagePacks) {
  for (const path of (await readdir(join(localeRoot, tag), { recursive: true })).sort()) {
    if (!path.endsWith('.json')) continue;
    localeFiles[`${tag}/${path.replaceAll('\\', '/')}`] = JSON.parse(await readFile(join(localeRoot, tag, path), 'utf8'));
  }
}
const catalogType = "import type { LocaleCatalog } from '../../src/i18n.js';\n";
/** @param {string} tag */
const moduleName = (tag) => 'catalog_' + tag.replaceAll('-', '_');
for (const { tag } of languagePacks) {
  await writeChanged(join(root, `packages/shared/dist/locales/${tag}.gen.ts`), header + '\n' + catalogType +
    '\nexport const catalog: LocaleCatalog = ' + JSON.stringify(loadLocale(localeFiles, tag), null, 2) + ';\n');
}
await writeChanged(join(root, 'packages/shared/dist/locales.gen.ts'), header +
  "\nimport type { LocaleCatalog } from '../src/i18n.js';\n" +
  languagePacks.map(({ tag }) => `import { catalog as ${moduleName(tag)} } from './locales/${tag}.gen.js';\n`).join('') +
  '\n/** Every listed language\'s catalog, by tag. */\nexport const locales: Readonly<Record<string, LocaleCatalog>> = {\n' +
  languagePacks.map(({ tag }) => `  ${JSON.stringify(tag)}: ${moduleName(tag)},\n`).join('') + '};\n');
await writeChanged(join(root, 'packages/shared/dist/locale-chunks.gen.ts'), header +
  "\nimport type { LocaleCatalog } from '../src/i18n.js';\n" +
  '\n/** Loads each listed language other than English, as its own chunk in the web bundle. */\n' +
  'export const catalogLoaders: Readonly<Record<string, () => Promise<LocaleCatalog>>> = {\n' +
  languagePacks.filter(({ tag }) => tag !== 'en').map(({ tag }) =>
    `  ${JSON.stringify(tag)}: () => import('./locales/${tag}.gen.js').then((module) => module.catalog),\n`).join('') + '};\n');
// Every demo flavour is one file in its folder, named by its id; the list is generated so adding one edits no shared file.
const flavourDirectory = join(root, 'apps/server/src/demo/seed/flavours');
const flavourIds = (await readdir(flavourDirectory)).map((file) => /^([a-z0-9]+(?:-[a-z0-9]+)*)\.ts$/.exec(file)?.[1])
  .filter((id) => id !== undefined && id !== 'index' && id !== 'types').sort();
/** @param {number} index */
const flavourName = (index) => `flavour${index}`;
await writeChanged(join(flavourDirectory, 'flavours.gen.ts'), header +
  '\n// Written by `pnpm generate` from the flavour files in this folder.\n' +
  "import type { DemoFlavour } from './types.js';\n" +
  flavourIds.map((id, index) => `import { flavour as ${flavourName(index)} } from './${id}.js';\n`).join('') +
  '\n/** Each flavour file\'s name and the flavour it exports. */\nexport const flavourFiles: readonly (readonly [string, DemoFlavour])[] = [\n' +
  // An id is only lowercase letters, digits and hyphens (the file name pattern above), so it is a literal as it stands.
  flavourIds.map((id, index) => `  ['${id}', ${flavourName(index)}],\n`).join('') + '];\n');
// Routes import email templates, which need the generated locales even on a clean checkout.
const { areaContributions } = await import('../apps/server/src/core/registry-areas.ts');
const { createServerRegistry } = await import('../apps/server/src/core/registry.ts');
// Load module descriptors at composition time; core never imports module code.
const modulesDirectory = join(root, 'apps/server/src/modules');
const modules = [];
for (const entry of (await readdir(modulesDirectory, { withFileTypes: true })).sort((a, b) =>
  a.name.localeCompare(b.name),
)) {
  if (!entry.isDirectory()) continue;
  const descriptor = await import(pathToFileURL(join(modulesDirectory, entry.name, 'index.ts')).href);
  for (const value of Object.values(descriptor)) {
    if (value && typeof value === 'object' && 'schemaFile' in value && 'id' in value) modules.push(value);
  }
}
const registry = createServerRegistry({ ...areaContributions, modules });
const app = new OpenAPIHono();
// Generation registers handlers without executing requests or contacting infrastructure.
registry.mount(
  app,
  () => async (_context, next) => {
    await next();
  },
  new Set(modules.map((module) => module.id)),
);
const document = app.getOpenAPI31Document({
  openapi: '3.1.0',
  info: { title: 'PlainGym API', version: buildInfo().version },
});
await writeChanged(join(root, 'packages/shared/dist/api-client.gen.ts'), await generateApiSource(document));

console.log('Generated route tree, OpenAPI client, and locales.');
