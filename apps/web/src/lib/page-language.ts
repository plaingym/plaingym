// SPDX-License-Identifier: AGPL-3.0-only
import { restoreHoldGymName, setupContracts, setupStatusResponseSchema, shellBootstrapResponseSchema, shellContracts, type ShellBootstrap } from '@plaingym/shared/contracts';
import { englishLanguage, listedLanguage } from '@plaingym/shared';
import { loadLanguage } from './i18n.js';
import { holdPageChoice } from './page-choice.js';
import { clearSetupChoice, isSetupPath, pastGymDetails, readSetupChoice, restoreStarted, type SetupChoice } from './setup-choice.js';

let prefetched: ShellBootstrap | undefined;
let firstAnswer: ShellBootstrap | undefined;
/** The answer the entry point read, kept after the shell's first load takes it, so the first frames know the gym's brand. */
export function peekFirstBootstrap(): ShellBootstrap | undefined {
  return firstAnswer;
}
/** The bootstrap the entry point read to choose the page's language, once: the shell's first load takes it. */
export function takePrefetchedBootstrap(): ShellBootstrap | undefined {
  const bootstrap = prefetched;
  prefetched = undefined;
  return bootstrap;
}

/** The language a page other than the kiosk shows for a bootstrap answer. */
export const bootstrapLanguage = (bootstrap: ShellBootstrap) => bootstrap.language ?? bootstrap.gym.language ?? englishLanguage;

/**
 * Whether setup has no more use for a kept choice: its status is past the gym details step, or setup is over. A finished
 * setup answers the status read with 404 while the bootstrap names the gym. A restore being verified answers the same,
 * the bootstrap naming its placeholder, and may still fail, so the choice stays, as it does in a tab with a restore it
 * started. Any other answer, or none, keeps the choice.
 */
async function setupUsedChoice(fetcher: typeof fetch, gym: ShellBootstrap['gym']) {
  try {
    const response = await fetcher(setupContracts.status.path, { credentials: 'same-origin', headers: { accept: 'application/json' } });
    if (response.status === 404) return gym.name !== restoreHoldGymName && !restoreStarted();
    const parsed = response.ok ? setupStatusResponseSchema.safeParse(await response.json()) : undefined;
    return Boolean(parsed?.success && pastGymDetails(parsed.data.data));
  } catch {
    return false;
  }
}

/**
 * Chooses and loads the page's language before the app is imported. The server resolves it with the bootstrap: this
 * page's `?lang=` (sent along, so the server can keep it in its cookie), the cookie, the signed-in person's own, the
 * gym's (the gym's own when the answer names no request language). The kiosk shows the gym's language. Without an
 * answer (no gym yet, or offline) the page is in English, except the setup wizard's with a listed language in `?lang=`.
 * The setup wizard shows the language its country screen chose, kept in the browser until the gym details save it; a
 * listed language in `?lang=` wins over it. Once setup is past those details, the wizard's page forgets the choice and
 * follows the gym.
 */
export async function startPageLanguage(fetcher: typeof fetch = fetch, location: Pick<Location, 'pathname' | 'search'> = window.location,
  setupChoice: () => SetupChoice | null = readSetupChoice) {
  const chosen = new URLSearchParams(location.search).get('lang');
  holdPageChoice(chosen);
  let language = englishLanguage, region: string | undefined, answer: ShellBootstrap | undefined;
  try {
    const response = await fetcher(shellContracts.bootstrap.path + (chosen ? '?lang=' + encodeURIComponent(chosen) : ''),
      { credentials: 'same-origin', headers: { accept: 'application/json' } });
    const parsed = response.ok ? shellBootstrapResponseSchema.safeParse(await response.json()) : undefined;
    if (parsed?.success) {
      prefetched = firstAnswer = answer = parsed.data.data;
      const { gym } = answer;
      language = /^\/kiosk(?:[/?#]|$)/.test(location.pathname) ? gym.language ?? englishLanguage : bootstrapLanguage(answer);
      region = gym.region;
    }
  } catch {
    // The shell's own bootstrap read shows the error; the page stays in English.
  }
  const setup = isSetupPath(location.pathname);
  // Before a gym exists the server can't answer `?lang=`, so the wizard reads it here.
  const asked = setup && chosen ? listedLanguage(chosen) : undefined;
  const kept = setup ? setupChoice() : null;
  if (kept) {
    // Without a bootstrap answer there is no gym language to show instead, so the choice serves this load.
    if (answer && await setupUsedChoice(fetcher, answer.gym)) clearSetupChoice();
    else ({ language, region } = { language: asked ?? kept.language, region: kept.region });
  } else if (!answer) language = asked ?? language;
  await loadLanguage(language, region);
}
