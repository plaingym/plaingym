// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { WebsiteDesign, WebsiteDesignState } from '@plaingym/shared/contracts';
import { createRegistries } from '../../lib/registries.js';
import { useBootstrap } from '../../app/context.js';
import { WebsiteDesignSettings } from './design.js';

vi.mock('../../app/context.js', async (original) => ({ ...await original<typeof import('../../app/context.js')>(), useBootstrap: vi.fn() }));
const id = (n: number) => '01900000-0000-7000-8000-' + String(n).padStart(12, '0');
const design = (status: WebsiteDesign['status'], extra: Partial<WebsiteDesign> = {}): WebsiteDesign => ({ id: id(status === 'draft' ? 1 : status === 'published' ? 2 : 3),
  status, mode: 'extend', revision: 2, cssBytes: 2048, assets: [{ name: 'hero.jpg', contentType: 'image/jpeg', bytes: 4096, file: 'a'.repeat(32) + '.jpg' }],
  publishedAt: status === 'draft' ? null : '2026-12-10T18:00:00Z', ...extra });
const empty: WebsiteDesignState = { draft: null, published: null, previous: null };
let stored: WebsiteDesignState;
const requests: { path: string; method: string; body: unknown }[] = [];
function serve(answer: (path: string, method: string, body: unknown) => Response | undefined = () => undefined) {
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET', body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path, method, body });
    return answer(path, method, body) ?? new Response(JSON.stringify({ data: stored }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
}
const refuse = (status: number, details: Record<string, string[]>) =>
  new Response(JSON.stringify({ error: { code: 'invalid_request', message: 'Refused', details } }), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.mocked(useBootstrap).mockReturnValue({ data: { gym: { timezone: 'UTC' } } } as unknown as ReturnType<typeof useBootstrap>);
  stored = empty; requests.length = 0; serve();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('the website design section', () => {
  it('registers for managers, whether or not the website module is on', () => {
    const sections = createRegistries().settingsSections;
    const section = sections.all().find((entry) => entry.id === 'settingsSections.website.design');
    expect(section).toMatchObject({ enabled: true, labelKey: 'website/design:title', permission: { kind: 'staff', capability: 'settings.manage' } });
    expect(sections.forModules(new Set()).some((entry) => entry.id === 'settingsSections.website.design')).toBe(true);
  });

  it('starts a draft from an uploaded stylesheet, and explains a refused one with its line', async () => {
    render(<WebsiteDesignSettings/>);
    expect(await screen.findByText(/The default theme/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Roll back' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Reset to default' }).hasAttribute('disabled')).toBe(true);
    serve((_path, method) => method === 'PUT' ? refuse(400, { css: ['import'], line: ['3'] }) : undefined);
    await userEvent.upload(screen.getByLabelText('Upload a stylesheet (.css)'), new File(['@import "x.css";'], 'site.css', { type: 'text/css' }));
    expect(await screen.findByText('The stylesheet uses @import, which isn’t allowed. (line 3)')).toBeTruthy();
    expect(requests.at(-1)).toMatchObject({ path: '/api/website/design', method: 'PUT', body: { revision: null, mode: 'extend', css: '@import "x.css";' } });
    stored = { ...empty, draft: design('draft') };
    serve();
    await userEvent.upload(screen.getByLabelText('Upload a stylesheet (.css)'), new File(['body{color:red}'], 'site.css', { type: 'text/css' }));
    expect(await screen.findByText('Stylesheet saved to the draft.')).toBeTruthy();
    expect(screen.getByText('Stylesheet: 2 KB')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Preview the draft' }).getAttribute('href')).toBe('/api/website/design/preview');
  });

  it('refuses a file name the server would refuse before uploading it, and sends a good one to the draft', async () => {
    stored = { ...empty, draft: design('draft') };
    render(<WebsiteDesignSettings/>);
    const input = await screen.findByLabelText(/Upload an image or font/);
    await userEvent.setup({ applyAccept: false }).upload(input, new File(['x'], 'bad name.svg', { type: 'image/svg+xml' }));
    expect(await screen.findByText(/Use a file name of letters/)).toBeTruthy();
    expect(requests.filter((request) => request.method === 'POST')).toEqual([]);
    await userEvent.upload(input, new File([new Uint8Array([137, 80, 78, 71])], 'logo.png', { type: 'image/png' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/assets', method: 'POST', body: { revision: 2, name: 'logo.png', base64: 'iVBORw==' } }));
  });

  it('offers the design kit and lists the draft\'s warnings without holding anything back', async () => {
    stored = { ...empty, draft: design('draft'), warnings: [{ kind: 'selector', name: '.hero', line: 4 },
      { kind: 'contrast', selector: '.pg-tagline', ratio: 2.8, minimum: 4.5, line: 9 }] };
    render(<WebsiteDesignSettings/>);
    const warnings = await screen.findByRole('region', { name: 'Check before you publish' });
    expect(within(warnings).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Line 4: .hero isn’t a name the website promises, so it may match nothing. The design kit lists the names that stay.',
      'Line 9: text may be hard to read in .pg-tagline. Its contrast is 2.8 to 1; aim for at least 4.5 to 1.',
    ]);
    const kit = screen.getByRole('link', { name: 'Download design kit' });
    expect(kit.getAttribute('href')).toBe('/api/website/design/kit');
    expect(kit.hasAttribute('download')).toBe(true);
    expect(screen.getByRole('button', { name: 'Publish' }).hasAttribute('disabled')).toBe(false);
  });

  it('publishes after a confirmation, and rolls back or resets the published design', async () => {
    stored = { draft: design('draft'), published: design('published', { mode: 'replace' }), previous: design('previous') };
    render(<WebsiteDesignSettings/>);
    expect(await screen.findByText(/Your design, published .* \(Replace the default theme\)\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Publish the draft' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/publish', method: 'POST', body: { revision: 2 } }));
    expect(await screen.findByText('Design published.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Reset to default' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reset to default' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/reset', body: { publishedId: id(2) } }));
    await userEvent.click(screen.getByRole('button', { name: 'Roll back' }));
    serve(() => refuse(409, { reason: ['revision_conflict'] }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Roll back' }));
    expect(await screen.findByText(/The design changed elsewhere/)).toBeTruthy();
  });
});
