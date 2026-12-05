// SPDX-License-Identifier: AGPL-3.0-only
import { shellBootstrapResponseSchema, shellContracts, type ShellBootstrap } from '@plaingym/shared/contracts';
import { englishLanguage } from '@plaingym/shared';
import { loadLanguage } from './i18n.js';
import { isSetupPath, readSetupChoice, type SetupChoice } from './setup-choice.js';

let prefetched: ShellBootstrap | undefined;
/** The bootstrap the entry point read to choose the page's language, once: the shell's first load takes it. */
export function takePrefetchedBootstrap(): ShellBootstrap | undefined {
  const bootstrap = prefetched;
  prefetched = undefined;
  return bootstrap;
}

/**
 * Chooses and loads the page's language before the app is imported. The server resolves it with the bootstrap: this
 * page's `?lang=` (sent along, so the server can keep it in its cookie), the cookie, the signed-in person's own, the
 * gym's (the gym's own when the answer names no request language). The kiosk shows the gym's language. Without an
 * answer (no gym yet, or offline) the page is in English. The setup wizard shows the language its first screen chose,
 * kept in the browser until the gym details save it.
 */
export async function startPageLanguage(fetcher: typeof fetch = fetch, location: Pick<Location, 'pathname' | 'search'> = window.location,
  setupChoice: () => SetupChoice | null = readSetupChoice) {
  const chosen = new URLSearchParams(location.search).get('lang');
  let language = englishLanguage, region: string | undefined;
  try {
    const response = await fetcher(shellContracts.bootstrap.path + (chosen ? '?lang=' + encodeURIComponent(chosen) : ''),
      { credentials: 'same-origin', headers: { accept: 'application/json' } });
    const parsed = response.ok ? shellBootstrapResponseSchema.safeParse(await response.json()) : undefined;
    if (parsed?.success) {
      prefetched = parsed.data.data;
      const { gym } = prefetched;
      language = (/^\/kiosk(?:[/?#]|$)/.test(location.pathname) ? gym.language : prefetched.language ?? gym.language) ?? englishLanguage;
      region = gym.region;
    }
  } catch {
    // The shell's own bootstrap read shows the error; the page stays in English.
  }
  const kept = isSetupPath(location.pathname) ? setupChoice() : null;
  if (kept) ({ language, region } = kept);
  await loadLanguage(language, region);
}
