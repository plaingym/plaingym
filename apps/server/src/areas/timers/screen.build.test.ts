// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLinkAssets } from '../../public/links/styles.build.mjs';
import { buildTimerScreenScript } from './screen.build.mjs';

async function inDirectory<T>(run: (directory: string) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), 'plaingym-timer-script-'));
  try { return await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

describe('the timer screen script build', () => {
  it('bundles the screen and the shared phase rule, and nothing else', async () => {
    await inDirectory(async (directory) => {
      const inputs = await buildTimerScreenScript(directory);
      expect(inputs.map((input) => input.split('/').at(-1)).sort()).toEqual(['screen.browser.ts', 'timer-phase.ts', 'timer-screen-client.ts']);
      const script = await readFile(join(directory, 'timer-screen.js'), 'utf8');
      expect(script.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      // A classic script that needs nothing from outside and nothing the strict policy refuses.
      expect(() => new Function(script)).not.toThrow();
      expect(script).not.toMatch(/\brequire\(|\bimport\b|\beval\(|new Function/);
    });
  });
  it('is part of the public assets the app build and the development server make', async () => {
    await inDirectory(async (directory) => {
      await buildLinkAssets(directory);
      expect(await readFile(join(directory, 'timer-screen.js'), 'utf8')).toContain('data-timer-screen');
    });
  });
});
