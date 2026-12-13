// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogLoaders } from '@plaingym/shared/locale-chunks';
import { catalog as english } from '@plaingym/shared/locales/en';
import { restoreHoldGymName } from '@plaingym/shared/contracts';
import { formatMinorUnits } from '@plaingym/shared/money';
import { displayLocale, loadLanguage, pageLanguage, t } from './i18n.js';
import { formatCount } from './count.js';
import { dateLabel } from './instant.js';
import { startPageLanguage, takePrefetchedBootstrap } from './page-language.js';
import { holdPageChoice } from './page-choice.js';

// Tests run from the repository root.
const webRoot = 'apps/web/src';
const gymId = '0190a000-0000-7000-8000-000000000001';
const bootstrap = (extra: Record<string, unknown> = {}, gym: Record<string, unknown> = {}) => ({ data: {
  gym: { id: gymId, name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [], ...gym },
  session: null, login: { password: true, magicLink: false }, ...extra,
} });

afterEach(async () => {
  await loadLanguage('en');
  takePrefetchedBootstrap();
  // `startPageLanguage` holds the page's `?lang=`; no later test's reads should repeat it.
  holdPageChoice(undefined);
});

describe('page language', () => {
  it('shows the page in Portuguese, with no raw keys, and formats with the gym\'s country', async () => {
    await loadLanguage('pt-BR', 'BR');
    expect(pageLanguage()).toBe('pt-BR');
    expect(document.documentElement.lang).toBe('pt-BR');
    expect(t('shell/shell:passwordSubmit')).toBe('Entrar');
    for (const [namespace, messages] of Object.entries(english)) {
      for (const message of Object.keys(messages)) expect(t(`${namespace}:${message}`)).not.toBe(`${namespace}:${message}`);
    }
    expect(displayLocale()).toBe('pt-BR');
    expect(formatCount(1234)).toBe('1.234');
    expect(dateLabel('2026-12-04T12:00:00Z', 'UTC')).toBe('4 de dez. de 2026');
    expect(formatMinorUnits(123456, 'BRL', displayLocale()).replace(/\s/g, ' ')).toBe('R$ 1.234,56');
  });
  it('shows a message\'s count in the page\'s formats, and picks its form from the number', async () => {
    const people = (count: number) => t('public/join:people', { count });
    expect([people(1), people(1234)]).toEqual(['1 person', '1,234 people']);
    await loadLanguage('pt-BR', 'BR');
    expect([people(1), people(1234)]).toEqual(['1 pessoa', '1.234 pessoas']);
    // English with the gym's country, also when another language's chunk fails to load.
    await loadLanguage('en', 'DE');
    expect(people(1234)).toBe('1.234 people');
    vi.spyOn(catalogLoaders, 'pt-BR').mockRejectedValueOnce(new Error('offline'));
    await loadLanguage('pt-BR', 'DE');
    expect([pageLanguage(), displayLocale(), people(1234)]).toEqual(['en', 'en-DE', '1.234 people']);
  });
  it('reads a namespace the language\'s catalog lacks in English', async () => {
    const full = await catalogLoaders['pt-BR']!();
    const without = Object.fromEntries(Object.entries(full).filter(([namespace]) => namespace !== 'announcements/screens'));
    vi.spyOn(catalogLoaders, 'pt-BR').mockResolvedValueOnce(without);
    await loadLanguage('pt-BR');
    expect(t('shell/shell:passwordSubmit')).toBe('Entrar');
    expect(t('announcements/screens:title')).toBe(english['announcements/screens']!.title);
  });
  it('keeps an English gym with no country exactly as before', async () => {
    await loadLanguage('en', null);
    expect([pageLanguage(), displayLocale(), document.documentElement.lang]).toEqual(['en', 'en', 'en']);
    expect(t('shell/shell:passwordSubmit')).toBe('Sign in');
    expect(formatCount(1234)).toBe('1,234');
    expect(dateLabel('2026-12-04T12:00:00Z', 'UTC')).toBe('Dec 4, 2026');
  });
  it('stays in English for a language with no chunk, or whose chunk fails to load', async () => {
    await loadLanguage('xx');
    expect(pageLanguage()).toBe('en');
    const failing = vi.spyOn(catalogLoaders, 'pt-BR').mockRejectedValueOnce(new Error('offline'));
    await loadLanguage('pt-BR', 'BR');
    expect(failing).toHaveBeenCalled();
    // English, still with the gym's country for formats.
    expect([pageLanguage(), displayLocale(), t('shell/shell:passwordSubmit')]).toEqual(['en', 'en-BR', 'Sign in']);
  });
});

describe('entry point language', () => {
  const fetcher = (body: unknown, ok = true) => vi.fn(async () => new Response(JSON.stringify(body), { status: ok ? 200 : 404 }));
  it('sends the page\'s ?lang= with the bootstrap, uses its answer, and hands that answer to the shell once', async () => {
    const answer = bootstrap({ language: 'pt-BR' }, { language: 'en' });
    const fetch = fetcher(answer);
    await startPageLanguage(fetch, { pathname: '/portal', search: '?lang=pt-BR&x=1' });
    expect(fetch).toHaveBeenCalledWith('/api/auth/bootstrap?lang=pt-BR', expect.objectContaining({ credentials: 'same-origin' }));
    expect(pageLanguage()).toBe('pt-BR');
    expect(takePrefetchedBootstrap()).toEqual(answer.data);
    expect(takePrefetchedBootstrap()).toBeUndefined();
  });
  it('shows the gym\'s language on the kiosk, whatever the request resolved', async () => {
    await startPageLanguage(fetcher(bootstrap({ language: 'en' }, { language: 'pt-BR', region: 'BR' })), { pathname: '/kiosk', search: '' });
    expect([pageLanguage(), displayLocale()]).toEqual(['pt-BR', 'pt-BR']);
  });
  it('shows the gym\'s language when the answer names no request language', async () => {
    await startPageLanguage(fetcher(bootstrap({}, { language: 'pt-BR', region: 'BR' })), { pathname: '/portal', search: '' });
    expect([pageLanguage(), displayLocale()]).toEqual(['pt-BR', 'pt-BR']);
  });
  it('stays in English without an answer', async () => {
    await startPageLanguage(fetcher({ error: { code: 'not_found' } }, false), { pathname: '/setup', search: '' });
    expect(pageLanguage()).toBe('en');
    expect(takePrefetchedBootstrap()).toBeUndefined();
    await startPageLanguage(vi.fn(async () => { throw new TypeError('offline'); }), { pathname: '/admin', search: '' });
    expect(pageLanguage()).toBe('en');
    await startPageLanguage(fetcher({ data: { language: 'pt-BR' } }), { pathname: '/admin', search: '' });
    expect(pageLanguage()).toBe('en');
  });
  it('shows the setup wizard in the language its country screen chose, before any gym exists, and nowhere else', async () => {
    const chosen = () => ({ region: 'BR', language: 'pt-BR', currency: 'BRL' });
    await startPageLanguage(fetcher({ error: { code: 'not_found' } }, false), { pathname: '/setup', search: '' }, chosen);
    expect([pageLanguage(), displayLocale(), t('setup/setup:fresh')]).toEqual(['pt-BR', 'pt-BR', 'Começar do zero']);
    await startPageLanguage(fetcher({ error: { code: 'not_found' } }, false), { pathname: '/admin', search: '' }, chosen);
    expect(pageLanguage()).toBe('en');
    // Without a kept choice the wizard follows the gym, as every page does.
    await startPageLanguage(fetcher(bootstrap({}, { language: 'pt-BR', region: 'BR' })), { pathname: '/setup/', search: '' }, () => null);
    expect(pageLanguage()).toBe('pt-BR');
    await loadLanguage('en', null);
  });
  it('shows a fresh install\'s setup wizard in a listed ?lang= with no kept choice, and nowhere else', async () => {
    const noGym = () => fetcher({ error: { code: 'not_found' } }, false);
    await startPageLanguage(noGym(), { pathname: '/setup', search: '?lang=pt-BR' }, () => null);
    expect([pageLanguage(), t('setup/setup:fresh')]).toEqual(['pt-BR', 'Começar do zero']);
    await startPageLanguage(noGym(), { pathname: '/setup', search: '?lang=zz' }, () => null);
    expect(pageLanguage()).toBe('en');
    await startPageLanguage(noGym(), { pathname: '/admin', search: '?lang=pt-BR' }, () => null);
    expect(pageLanguage()).toBe('en');
    // A gym's answer stands: the server read `?lang=` for it, or ignored it with the switcher off.
    await startPageLanguage(fetcher(bootstrap({}, { language: 'en' })), { pathname: '/setup', search: '?lang=pt-BR' }, () => null);
    expect(pageLanguage()).toBe('en');
    await loadLanguage('en', null);
  });
});

describe('the setup wizard\'s kept country choice', () => {
  const kept = JSON.stringify({ region: 'BR', language: 'pt-BR', currency: 'BRL' });
  const setupPage = { pathname: '/setup', search: '' };
  /** Answers the bootstrap with a gym (or 404 before one exists) and the setup status with `status`. */
  const server = (gym: Record<string, unknown> | null, status: { currentStep: number; completed?: boolean } | number) =>
    vi.fn(async (path: RequestInfo | URL) => {
      if (String(path) !== '/api/setup') return gym ? Response.json(bootstrap({}, gym)) : Response.json({}, { status: 404 });
      return typeof status === 'number' ? Response.json({}, { status })
        : Response.json({ data: { completed: false, completedSteps: [], revision: 1, ...status } });
    });
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('setup.country', kept); });
  afterEach(() => { localStorage.clear(); sessionStorage.clear(); });

  it.each([
    ['past the gym details', { currentStep: 3 }],
    ['completed', { currentStep: 8, completed: true }],
    ['over, so its status is gone', 404],
  ])('is forgotten once setup is %s, and the page shows the gym\'s language', async (_, status) => {
    await startPageLanguage(server({ language: 'en', region: 'CA' }, status), setupPage);
    expect([pageLanguage(), displayLocale()]).toEqual(['en', 'en-CA']);
    expect(localStorage.getItem('setup.country')).toBeNull();
  });

  it.each([
    ['no gym exists yet', null, { currentStep: 0 }],
    ['only the owner is saved', {}, { currentStep: 2 }],
    ['the status read fails', {}, 503],
    ['neither read finds anything', null, 404],
    ['a restore started elsewhere is being verified', { name: restoreHoldGymName }, 404],
    ['the bootstrap read finds nothing, whatever the status says', null, { currentStep: 3 }],
  ])('is kept while %s', async (_, gym, status) => {
    await startPageLanguage(server(gym, status), setupPage);
    expect([pageLanguage(), displayLocale()]).toEqual(['pt-BR', 'pt-BR']);
    expect(localStorage.getItem('setup.country')).toBe(kept);
  });

  it('is kept while this tab\'s restore holds the setup status', async () => {
    sessionStorage.setItem('setup.restore', gymId);
    await startPageLanguage(server({}, 404), setupPage);
    expect(localStorage.getItem('setup.country')).toBe(kept);
  });

  it('gives way to a listed language in ?lang=', async () => {
    await startPageLanguage(server(null, { currentStep: 0 }), { pathname: '/setup', search: '?lang=en' });
    expect([pageLanguage(), displayLocale()]).toEqual(['en', 'en-BR']);
    expect(localStorage.getItem('setup.country')).toBe(kept);
    await startPageLanguage(server(null, { currentStep: 0 }), { pathname: '/setup', search: '?lang=zz' });
    expect(pageLanguage()).toBe('pt-BR');
  });
});

describe('web bundle', () => {
  function sources(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
      ? sources(join(directory, entry.name)) : /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [join(directory, entry.name)] : []);
  }
  it('bundles English only and loads each other language as its own chunk', () => {
    // The module with every language is the server's; the web app imports English and the chunk loaders.
    const offenders = sources(webRoot).filter((file) => /from '@plaingym\/shared\/locales'/.test(readFileSync(file, 'utf8')));
    expect(offenders.map((file) => relative(webRoot, file))).toEqual([]);
    expect(Object.keys(catalogLoaders)).toEqual(['pt-BR']);
    const chunks = readFileSync('packages/shared/dist/locale-chunks.gen.ts', 'utf8');
    expect(chunks).toContain("import('./locales/pt-BR.gen.js')");
    expect(chunks).not.toMatch(/^import (?!type)/m);
  });
  it('loads the catalog before importing the app', () => {
    const entry = readFileSync(join(webRoot, 'main.tsx'), 'utf8');
    expect(entry).not.toMatch(/from '\.\/app'/);
    expect(entry).toMatch(/startPageLanguage\(\)\.then\(\(\) => import\('\.\/app'\)\)/);
  });
});
