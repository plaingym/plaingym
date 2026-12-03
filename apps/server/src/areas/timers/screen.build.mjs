// SPDX-License-Identifier: AGPL-3.0-only
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Bundles the timer screen script (`screen.browser.ts` with the shared phase rule) into `destination/timer-screen.js`.
 * @param {string} destination
 * @returns {Promise<string[]>} the source files in the bundle, as esbuild names them */
export async function buildTimerScreenScript(destination) {
  const result = await build({ stdin: { contents: 'import { timerScreenBrowser } from "./screen.browser.ts"; timerScreenBrowser();',
    resolveDir: dirname(fileURLToPath(import.meta.url)), sourcefile: 'timer-screen-client.ts' },
    bundle: true, write: false, metafile: true, platform: 'browser', format: 'iife', target: 'es2022', legalComments: 'eof',
    banner: { js: '// SPDX-License-Identifier: AGPL-3.0-only' } });
  const script = result.outputFiles[0];
  if (!script) throw new Error('Timer screen browser build produced no output');
  await mkdir(destination, { recursive: true });
  await writeFile(join(destination, 'timer-screen.js'), script.text);
  return Object.keys(result.metafile.inputs);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildTimerScreenScript(resolve(process.argv[2] ?? 'apps/web/dist'));
}
