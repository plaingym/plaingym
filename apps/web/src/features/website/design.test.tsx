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
  publishedAt: status === 'draft' ? null : '2026-12-10T18:00:00Z', partials: [], pages: [], ...extra });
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
    serve((_path, method) => method === 'PUT' ? refuse(400, { css: ['layer'], line: ['2'], detail: ['pg-source-guard'] }) : undefined);
    await userEvent.upload(screen.getByLabelText('Replace the stylesheet (.css)'), new File(['@layer pg-source-guard;'], 'site.css', { type: 'text/css' }));
    expect(await screen.findByText('The stylesheet names the cascade layer pg-source-guard, which the app keeps for the Source code link. (line 2)')).toBeTruthy();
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

  it('sends a partial\'s HTML to the draft, explains refused HTML with its line, and goes back to the app\'s own part', async () => {
    render(<WebsiteDesignSettings/>);
    expect(await screen.findByText('Header, footer and home banner')).toBeTruthy();
    expect(screen.getAllByText('The app\'s own.')).toHaveLength(3);
    serve((path) => path.endsWith('/partials') ? refuse(400, { html: ['handler'], line: ['2'], detail: ['onclick'] }) : undefined);
    const header = screen.getAllByLabelText('Upload HTML (.html)')[0]!;
    await userEvent.upload(header, new File(['<p>Hi</p>\n<p onclick="x()">x</p>'], 'header.html', { type: 'text/html' }));
    expect(await screen.findByText('The HTML uses the event handler onclick, which isn’t allowed. (line 2)')).toBeTruthy();
    expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/partials', method: 'PUT', body: { revision: null, name: 'header', html: '<p>Hi</p>\n<p onclick="x()">x</p>' } });
    stored = { ...empty, draft: design('draft', { partials: [{ name: 'header', bytes: 3000 }] }) };
    serve();
    await userEvent.upload(header, new File(['<p>{{gym.name}}</p>'], 'header.html', { type: 'text/html' }));
    expect(await screen.findByText('HTML saved to the draft.')).toBeTruthy();
    expect(screen.getByText('3 KB')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Use the app\'s own' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/partials', method: 'PUT', body: { revision: 2, name: 'header', html: '' } }));
  });

  it('adds an extra page with its title, address and HTML, then renames, previews and removes it', async () => {
    stored = { ...empty, draft: design('draft') };
    render(<WebsiteDesignSettings/>);
    expect(await screen.findByText('No pages yet.')).toBeTruthy();
    const form = screen.getByRole('heading', { name: 'Add a page' }).closest('form')!;
    await userEvent.type(within(form).getByLabelText('Title in the navigation'), 'Kids program');
    await userEvent.type(within(form).getByLabelText(/^Address/), 'Kids Program');
    await userEvent.upload(within(form).getByLabelText('The page\'s HTML (.html)'), new File(['<h2>Kids</h2>{{schedule}}'], 'kids.html', { type: 'text/html' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Add the page' }));
    expect(await screen.findByText(/Give the page a title and an address/)).toBeTruthy();
    expect(requests.filter((request) => request.path.endsWith('/pages'))).toEqual([]);
    await userEvent.clear(within(form).getByLabelText(/^Address/));
    await userEvent.type(within(form).getByLabelText(/^Address/), 'kids-program');
    expect(within(form).getByText('Lowercase letters, digits and dashes. The page is at /p/kids-program.')).toBeTruthy();
    stored = { ...empty, draft: design('draft', { pages: [{ place: 0, slug: 'kids-program', title: 'Kids program', bytes: 1024 }] }) };
    await userEvent.click(within(form).getByRole('button', { name: 'Add the page' }));
    expect(await screen.findByText('Page saved to the draft.')).toBeTruthy();
    expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/pages', method: 'PUT',
      body: { revision: 2, slug: 'kids-program', title: 'Kids program', html: '<h2>Kids</h2>{{schedule}}' } });
    const row = screen.getByText('/p/kids-program').closest('li')!;
    expect(screen.getByRole('link', { name: 'Preview the page: Kids program' }).getAttribute('href')).toBe('/api/website/design/preview?p=kids-program');
    const title = within(row).getByLabelText('Title in the navigation');
    await userEvent.clear(title); await userEvent.type(title, 'Kids');
    await userEvent.click(within(row).getByRole('button', { name: 'Save the title' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/pages', method: 'PUT', body: { revision: 2, slug: 'kids-program', title: 'Kids' } }));
    expect((requests.at(-1)!.body as { html?: string }).html).toBeUndefined();
    await userEvent.click(screen.getByRole('button', { name: 'Remove the page: Kids program' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/pages', method: 'DELETE', body: { revision: 2, place: 0, slug: 'kids-program' } }));
  });

  it('lists a page saved by a newer version with Remove only, counts it toward the limit, and removes it by its place and slug', async () => {
    const pages = Array.from({ length: 9 }, (_, at) => ({ place: at, slug: 'p' + at, title: 'Page ' + at, bytes: 10 }));
    stored = { ...empty, draft: design('draft', { pages, unreadablePages: [{ place: 9, slug: 'future' }] }) };
    render(<WebsiteDesignSettings/>);
    const row = (await screen.findByText('future')).closest('li')!;
    expect(within(row).getByText(/Saved by a newer version of the app/)).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /^Move/ })).toBeNull();
    expect(within(row).queryByRole('link')).toBeNull();
    // Nine readable pages and one unreadable one fill the limit.
    expect(screen.getByText('The draft has 10 pages, the most it can hold.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Add a page' })).toBeNull();
    stored = { ...empty, draft: design('draft', { pages, revision: 3 }) };
    await userEvent.click(within(row).getByRole('button', { name: 'Remove the page: future' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/pages', method: 'DELETE', body: { revision: 2, place: 9, slug: 'future' } }));
    expect(await screen.findByRole('heading', { name: 'Add a page' })).toBeTruthy();
    expect(screen.queryByText('future')).toBeNull();
  });

  it('names a page saved without an address by its place, and removes it', async () => {
    stored = { ...empty, draft: design('draft', { unreadablePages: [{ place: 2, slug: null }] }) };
    render(<WebsiteDesignSettings/>);
    await userEvent.click(await screen.findByRole('button', { name: 'Remove the page: Page 3, without an address' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/pages', method: 'DELETE', body: { revision: 2, place: 2, slug: null } }));
  });

  it('warns when the draft or the published stylesheet no longer passes the check, and says what to do', async () => {
    stored = { ...empty, draft: design('draft', { cssRefusal: { reason: 'url', line: 3 } }), published: design('published', { cssRefusal: { reason: 'import' } }) };
    render(<WebsiteDesignSettings/>);
    const draft = await screen.findByRole('region', { name: 'The draft’s stylesheet needs a fix' }), live = screen.getByRole('region', { name: 'The published stylesheet needs a fix' });
    expect(draft.textContent).toContain('no longer passes the check');
    expect(draft.textContent).toContain('It names an address that isn’t one of your uploaded files');
    expect(draft.textContent).toContain('(line 3)');
    expect(draft.textContent).toContain('Upload a fixed stylesheet.');
    expect(live.textContent).toContain('your website loads none of its styles');
    expect(live.textContent).toContain('It uses @import.');
    expect(live.textContent).not.toContain('(line');
  });

  it('shows no stylesheet warning for a design that passes', async () => {
    stored = { ...empty, draft: design('draft'), published: design('published') };
    render(<WebsiteDesignSettings/>);
    await screen.findByText('Your own pages');
    expect(screen.queryByText(/needs a fix/)).toBeNull();
  });

  it('moves an extra page up or down, with the buttons off at the ends', async () => {
    stored = { ...empty, draft: design('draft', { pages: [{ place: 0, slug: 'kids', title: 'Kids', bytes: 10 }, { place: 1, slug: 'teens', title: 'Teens', bytes: 10 }] }) };
    render(<WebsiteDesignSettings/>);
    // Each button is named for its page, so one page's button can't be mistaken for another's.
    const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
    await screen.findByText('/p/kids');
    expect(button('Move up: Kids').disabled).toBe(true);
    expect(button('Move down: Teens').disabled).toBe(true);
    expect(button('Move down: Kids').disabled).toBe(false);
    expect(screen.getAllByRole('button', { name: /^Move up/ }).map((item) => item.getAttribute('aria-label'))).toEqual(['Move up: Kids', 'Move up: Teens']);
    expect(screen.getAllByRole('button', { name: /^Remove the page/ }).map((item) => item.getAttribute('aria-label'))).toEqual(['Remove the page: Kids', 'Remove the page: Teens']);
    expect(screen.getAllByRole('link', { name: /^Preview the page/ }).map((item) => item.getAttribute('aria-label'))).toEqual(['Preview the page: Kids', 'Preview the page: Teens']);
    await userEvent.click(button('Move up: Teens'));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/pages/move', method: 'POST', body: { revision: 2, slug: 'teens', direction: 'up' } }));
    await userEvent.click(button('Move down: Kids'));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ path: '/api/website/design/pages/move', method: 'POST', body: { revision: 2, slug: 'kids', direction: 'down' } }));
  });

  it('keeps Publish off with a hint while the draft has neither a stylesheet nor HTML, and explains the server\'s refusal', async () => {
    stored = { draft: design('draft', { cssBytes: null }), published: null, previous: null };
    render(<WebsiteDesignSettings/>);
    const button = await screen.findByRole('button', { name: 'Publish' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute('aria-describedby')).toBe('design-publish-hint');
    expect(screen.getByText(/Add a stylesheet or your own HTML before you publish/)).toBeTruthy();
    cleanup();
    // A draft emptied elsewhere since it loaded: the server refuses it with the same reason.
    stored = { draft: design('draft', { cssBytes: null, partials: [{ name: 'footer', bytes: 20 }] }), published: null, previous: null };
    render(<WebsiteDesignSettings/>);
    await userEvent.click(await screen.findByRole('button', { name: 'Publish' }));
    serve((path) => path.endsWith('/publish') ? refuse(409, { design: ['empty'] }) : undefined);
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Publish the draft' }));
    expect(await screen.findByText(/Add a stylesheet or your own HTML before you publish/)).toBeTruthy();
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
