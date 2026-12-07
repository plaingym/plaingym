// SPDX-License-Identifier: AGPL-3.0-only
import { createServer as httpServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createServer } from 'vite';
import { developmentProxy } from '../../dev-proxy.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); cleanups.length = 0; });
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  return String((server.address() as AddressInfo).port);
}
it('proxies signed pages, assets, returns and POSTs with sandbox authority, cookies and query intact', async () => {
  const seen: { url: string | undefined; host: string | undefined; cookie: string | undefined; method: string | undefined }[] = [];
  const backend = httpServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, cookie: req.headers.cookie, method: req.method });
    if (req.url === '/l/return?returned=1') { res.writeHead(302, { location: '/l/example?returned=1', 'set-cookie': 'return=cleared; Path=/l; HttpOnly' }); res.end(); }
    else { res.writeHead(req.url === '/l/invalid' ? 404 : 200, { 'content-type': req.url?.endsWith('.css') ? 'text/css' : 'text/html' }); res.end('server-rendered'); }
  });
  const backendPort = await listen(backend);
  // Its own dependency cache: the shared one belongs to any running dev server, which would lose its bundles.
  const cacheDir = await mkdtemp(join(tmpdir(), 'plaingym-dev-proxy-'));
  cleanups.push(() => rm(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // No dependency discovery: the optimizer could still be writing a deps_temp_* folder there when the removal runs.
  const vite = await createServer({ configFile: false, appType: 'custom', cacheDir, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, proxy: developmentProxy(backendPort) } });
  cleanups.push(() => vite.close());
  const frontend = httpServer((req, res) => vite.middlewares(req, res, () => { res.statusCode = 418; res.end('SPA'); }));
  const port = await listen(frontend);
  const headers = { host: 'sample.demo.localhost', cookie: 'scope=local', origin: 'https://sample.demo.localhost' };
  async function get(path: string, method = 'GET') {
    return new Promise<{ status: number; text: string; location?: string; cookie?: string[] }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, text, ...(res.headers.location ? { location: res.headers.location } : {}), ...(res.headers['set-cookie'] ? { cookie: res.headers['set-cookie'] } : {}) }));
      }); req.on('error', reject); req.end();
    });
  }
  for (const path of ['/l/example?tablet=1', '/l/styles.css', '/l/client.js', '/l/invalid', '/l/return?returned=1', '/join?plan=example', '/public/pages/styles.css']) {
    const response = await get(path);
    expect(response.status).toBe(path === '/l/invalid' ? 404 : path.startsWith('/l/return') ? 302 : 200);
    if (response.status === 302) { expect(response.location).toBe('/l/example?returned=1'); expect(response.cookie?.[0]).toContain('HttpOnly'); }
    else expect(response.text).toBe('server-rendered');
  }
  await get('/api/links/example/complete', 'POST');
  expect(seen).toHaveLength(8);
  expect(seen.map(request => ({ host: request.host, cookie: request.cookie }))).toEqual(Array.from({ length: 8 }, () => ({ host: headers.host, cookie: headers.cookie })));
  expect(seen[0]?.url).toBe('/l/example?tablet=1'); expect(seen[5]?.url).toBe('/join?plan=example'); expect(seen[7]?.method).toBe('POST');
  expect((await fetch(`http://127.0.0.1:${port}/login`)).status).toBe(418);
  expect((await fetch(`http://127.0.0.1:${port}/joined`)).status).toBe(418);
  // Without a demo entry host, every root and /demo stays on Vite.
  for (const path of ['/', '/demo', '/demo-assets/landing.css']) expect((await get(path)).status).toBe(418);
  // The display link's pages, the public timer page with its state read, and the scripts those pages load.
  const screens = ['/display/example', '/display/example/leaderboard', '/display/example/documents/sample',
    '/display/example/documents/sample/file', '/display/example/timers/sample', '/timer/sample', '/timer/sample/state',
    '/public/displays/refresh.js', '/public/timers/screen.js'];
  seen.length = 0;
  for (const path of screens) expect(await get(path)).toMatchObject({ status: 200, text: 'server-rendered' });
  await get('/display/example/timers/sample/run', 'POST');
  expect(seen).toEqual([...screens.map(url => ({ url, host: headers.host, cookie: headers.cookie, method: 'GET' })),
    { url: '/display/example/timers/sample/run', host: headers.host, cookie: headers.cookie, method: 'POST' }]);
  // Web app paths that only start with the same letters stay on Vite.
  for (const path of ['/display', '/displays', '/displays/example', '/timer', '/timers', '/timers/example', '/admin/timers', '/public/timers', '/public/displays-other/x.js']) {
    expect((await get(path)).status).toBe(418);
  }
  // The public private-lesson pages with their script, and the page a staff invitation link opens.
  const pages = ['/privates', '/privates?service=sample', '/privates/client.js', '/privates/return', '/privates/cancel/sample',
    '/staff-invitation', '/staff-invitation?token=sample'];
  seen.length = 0;
  for (const path of pages) expect(await get(path)).toMatchObject({ status: 200, text: 'server-rendered' });
  await get('/privates/release', 'POST');
  expect(seen).toEqual([...pages.map(url => ({ url, host: headers.host, cookie: headers.cookie, method: 'GET' })),
    { url: '/privates/release', host: headers.host, cookie: headers.cookie, method: 'POST' }]);
  // The web app's own private-lesson screens and look-alike paths stay on Vite.
  for (const path of ['/admin/privates', '/portal/privates', '/portal/privates/book', '/privates-other', '/staff-invitations',
    '/staff-invitation/sample', '/admin/staff-invitation']) {
    expect((await get(path)).status, path).toBe(418);
  }
});
it('sends only the demo entry host\'s root, /demo and page assets to the server', async () => {
  const seen: { url: string | undefined; host: string | undefined }[] = [];
  const backend = httpServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host });
    if (req.url === '/demo') { res.writeHead(302, { location: '/' }); res.end(); } else { res.writeHead(200); res.end('server-rendered'); }
  });
  const backendPort = await listen(backend);
  const cacheDir = await mkdtemp(join(tmpdir(), 'plaingym-dev-proxy-'));
  cleanups.push(() => rm(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const vite = await createServer({ configFile: false, appType: 'custom', cacheDir, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, proxy: developmentProxy(backendPort, 'demo.localhost') } });
  cleanups.push(() => vite.close());
  const frontend = httpServer((req, res) => vite.middlewares(req, res, () => { res.statusCode = 418; res.end('SPA'); }));
  const port = await listen(frontend);
  const get = (host: string, path: string) => new Promise<{ status: number; text: string; location?: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { host } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, text, ...(res.headers.location ? { location: res.headers.location } : {}) }));
    }); req.on('error', reject); req.end();
  });
  expect(await get('demo.localhost', '/')).toEqual({ status: 200, text: 'server-rendered' });
  expect(await get('demo.localhost', '/?ref=readme')).toEqual({ status: 200, text: 'server-rendered' });
  expect(await get('demo.localhost', '/demo')).toEqual({ status: 302, text: '', location: '/' });
  expect(await get('demo.localhost', '/demo-assets/landing-0123456789abcdef.css')).toEqual({ status: 200, text: 'server-rendered' });
  // The showcase, private copies and other dev hosts keep the SPA root and /demo start page.
  for (const host of ['showcase.demo.localhost', 'sample.demo.localhost', '127.0.0.1:5173']) {
    for (const path of ['/', '/demo', '/demo-assets/landing-0123456789abcdef.css']) expect((await get(host, path)).status).toBe(418);
  }
  // Other SPA paths on the entry host stay on Vite as well.
  for (const path of ['/demos', '/demo/next', '/portal']) expect((await get('demo.localhost', path)).status).toBe(418);
  expect(seen).toEqual([{ url: '/', host: 'demo.localhost' }, { url: '/?ref=readme', host: 'demo.localhost' },
    { url: '/demo', host: 'demo.localhost' }, { url: '/demo-assets/landing-0123456789abcdef.css', host: 'demo.localhost' }]);
});
