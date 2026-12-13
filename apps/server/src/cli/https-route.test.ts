// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapSecrets } from '../core/secret-files.js';
import {
  checkInterval, checkRoute, fetchOrigin, initOriginFiles, localCertificateFiles, opensslCertificate, originAdvice, originCheck, requestProblem,
  setupState, waitUntil, type FetchOrigin, type MakeCertificate, type OriginAnswer,
} from './https-route.js';
import { runInit, runSetupLink } from './init.js';

const hasOpenssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
const posix = process.platform !== 'win32';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'plaingym-https-route-')); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const nonceFile = () => join(directory, 'origin', 'nonce');
const routeEnv = (route: string, host: string): NodeJS.ProcessEnv => ({ HTTPS_ROUTE: route, GYM_HOSTNAME: host });
const failure = (code: string) => Object.assign(new Error(code), { code });

describe('the HTTPS route check', () => {
  it('leaves an install without a route alone', () => {
    expect(checkRoute({ GYM_HOSTNAME: 'gym.example.org' })).toBeUndefined();
  });

  it('takes a name without a port for every public route', () => {
    for (const route of ['certificate', 'tunnel', 'proxy'])
      expect(checkRoute(routeEnv(route, 'gym.example.org'))).toEqual({ route, origin: new URL('https://gym.example.org') });
    expect(() => checkRoute(routeEnv('tunnel', 'gym.example.org:8443'))).toThrow(/without a port or an IP address; it holds gym\.example\.org:8443/);
    expect(() => checkRoute(routeEnv('certificate', '203.0.113.5'))).toThrow(/without a port or an IP address/);
    expect(() => checkRoute({ HTTPS_ROUTE: 'proxy', PUBLIC_ORIGIN: 'http://gym.example.org' })).toThrow(/must start with https:\/\//);
  });

  it('keeps local test mode off every public hostname', () => {
    expect(checkRoute(routeEnv('local', '192.168.1.20:8443'))?.origin.host).toBe('192.168.1.20:8443');
    expect(checkRoute(routeEnv('local', '10.0.0.7:8443'))?.route).toBe('local');
    expect(checkRoute(routeEnv('local', '[fd00::20]:8443'))?.route).toBe('local');
    for (const host of ['gym.example.org:8443', '203.0.113.5:8443', '192.168.1.20', '[2001:db8::1]:8443', '127.0.0.1:8443', '192.168.1.20:9443'])
      expect(() => checkRoute(routeEnv('local', host)), host).toThrow(/^Local test mode runs on the NAS's own address/);
  });

  it('checks the address Caddy serves, refusing a PUBLIC_ORIGIN apart from it', () => {
    const local = { ...routeEnv('local', 'gym.example.org:8443'), PUBLIC_ORIGIN: 'https://192.168.1.20:8443' };
    expect(() => checkRoute(local)).toThrow('PUBLIC_ORIGIN is https://192.168.1.20:8443, but Caddy serves the x-gym-hostname line\'s address, gym.example.org:8443: leave PUBLIC_ORIGIN empty');
    expect(() => checkRoute({ ...routeEnv('local', '192.168.1.20:8443'), PUBLIC_ORIGIN: 'https://192.168.1.30:8443' })).toThrow(/^PUBLIC_ORIGIN is /);
    expect(() => checkRoute({ ...routeEnv('certificate', '192.168.1.20:8443'), PUBLIC_ORIGIN: 'https://gym.example.org' })).toThrow(/^PUBLIC_ORIGIN is /);
    expect(checkRoute({ ...routeEnv('proxy', 'Gym.Example.org'), PUBLIC_ORIGIN: 'https://gym.example.org/' })?.origin.origin).toBe('https://gym.example.org');
  });

  it('refuses a route it does not know', () => {
    expect(() => checkRoute(routeEnv('direct', 'gym.example.org'))).toThrow('HTTPS_ROUTE is "direct": it must be certificate, tunnel, proxy or local (the x-https line in use in compose.yaml)');
  });
});

describe('the origin check files', () => {
  it('does nothing without PLAINGYM_ORIGIN_NONCE_FILE', () => {
    expect(initOriginFiles({}, undefined)).toEqual([]);
  });

  it('makes a random value anyone may read, keeps it, and replaces a damaged one', () => {
    const env = { PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    expect(initOriginFiles(env, undefined)).toEqual([`generated PLAINGYM_ORIGIN_NONCE_FILE ${nonceFile()}`]);
    const value = readFileSync(nonceFile(), 'utf8');
    expect(value).toMatch(/^[0-9a-f]{32}$/);
    if (posix) expect(statSync(nonceFile()).mode & 0o777).toBe(0o644);
    expect(initOriginFiles(env, undefined)).toEqual([`kept PLAINGYM_ORIGIN_NONCE_FILE ${nonceFile()}`]);
    expect(readFileSync(nonceFile(), 'utf8')).toBe(value);
    writeFileSync(nonceFile(), 'half');
    expect(initOriginFiles(env, undefined)[0]).toBe(`generated PLAINGYM_ORIGIN_NONCE_FILE ${nonceFile()}`);
    expect(readFileSync(nonceFile(), 'utf8')).not.toBe(value);
    expect(readdirSync(join(directory, 'origin'))).toEqual(['nonce']);
  });

  it('makes local test mode\'s certificate for the NAS\'s address only in that route', () => {
    const makeCertificate = vi.fn<MakeCertificate>();
    const env = { ...routeEnv('local', '[fd00::20]:8443'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    const lines = initOriginFiles(env, checkRoute(env), { makeCertificate });
    expect(lines[1]).toBe(`made the local test certificate for fd00::20 ${join(directory, 'origin', 'local-test.crt')}`);
    expect(makeCertificate).toHaveBeenCalledWith('fd00::20', localCertificateFiles(join(directory, 'origin')));
    const tunnel = { ...routeEnv('tunnel', 'gym.example.org'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    expect(initOriginFiles(tunnel, checkRoute(tunnel), { makeCertificate })).toHaveLength(1);
    expect(makeCertificate).toHaveBeenCalledTimes(1);
  });

  it('checks again and makes the files under the directory\'s lock, taking none when it keeps them', () => {
    const env = { ...routeEnv('local', '192.168.1.20:8443'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    const release = vi.fn(), events: string[] = [];
    const lock = vi.fn((origin: string) => {
      events.push('lock');
      // Another init made the value while this one waited: it is kept, and only the certificate is made.
      mkdirSync(origin, { recursive: true });
      writeFileSync(nonceFile(), 'a'.repeat(32));
      return () => { events.push('release'); release(); };
    });
    const makeCertificate = vi.fn<MakeCertificate>((_address, files) => {
      events.push('make');
      writeFileSync(files.certificate, 'certificate');
      writeFileSync(files.key, 'key');
    });
    expect(initOriginFiles(env, checkRoute(env), { lock, makeCertificate })).toEqual([
      `kept PLAINGYM_ORIGIN_NONCE_FILE ${nonceFile()}`, `made the local test certificate for 192.168.1.20 ${join(directory, 'origin', 'local-test.crt')}`,
    ]);
    expect(lock).toHaveBeenCalledExactlyOnceWith(join(directory, 'origin'));
    expect(events).toEqual(['lock', 'make', 'release']);
    const tunnel = { ...routeEnv('tunnel', 'gym.example.org'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    expect(initOriginFiles(tunnel, checkRoute(tunnel), { lock })).toEqual([`kept PLAINGYM_ORIGIN_NONCE_FILE ${nonceFile()}`]);
    expect(lock).toHaveBeenCalledOnce();
  });

  it.skipIf(!hasOpenssl)('keeps the certificate while it names the address and has 30 days left', () => {
    const env = { ...routeEnv('local', '192.168.1.20:8443'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    const files = localCertificateFiles(join(directory, 'origin'));
    const at = (days: number) => ({ now: () => new Date(Date.now() + days * 24 * 60 * 60 * 1000) });
    expect(initOriginFiles(env, checkRoute(env))[1]).toMatch(/^made the local test certificate for 192\.168\.1\.20 /);
    const certificate = new X509Certificate(readFileSync(files.certificate));
    expect(certificate.checkIP('192.168.1.20')).toBe('192.168.1.20');
    expect(certificate.ca).toBe(false);
    if (posix) {
      expect(statSync(files.key).mode & 0o777).toBe(0o600);
      expect(statSync(files.certificate).mode & 0o777).toBe(0o644);
    }
    expect(initOriginFiles(env, checkRoute(env), at(360))[1]).toMatch(/^kept the local test certificate/);
    expect(new X509Certificate(readFileSync(files.certificate)).fingerprint256).toBe(certificate.fingerprint256);
    expect(initOriginFiles(env, checkRoute(env), at(370))[1]).toMatch(/^made the local test certificate/);
    // A key that isn't the certificate's, as a start stopped between the two renames leaves.
    const kept = readFileSync(files.certificate, 'utf8');
    const other = localCertificateFiles(join(directory, 'other'));
    mkdirSync(join(directory, 'other'));
    opensslCertificate('192.168.1.20', other);
    copyFileSync(other.key, files.key);
    expect(initOriginFiles(env, checkRoute(env))[1]).toMatch(/^made the local test certificate/);
    expect(readFileSync(files.certificate, 'utf8')).not.toBe(kept);
    expect(initOriginFiles(env, checkRoute(env))[1]).toMatch(/^kept the local test certificate/);
    const moved = { ...env, GYM_HOSTNAME: '192.168.1.21:8443' };
    expect(initOriginFiles(moved, checkRoute(moved))[1]).toMatch(/^made the local test certificate for 192\.168\.1\.21 /);
    expect(readdirSync(join(directory, 'origin')).sort()).toEqual(['local-test.crt', 'local-test.key', 'nonce']);
  });
});

describe('the request through the gym\'s address', () => {
  it.skipIf(!hasOpenssl)('verifies the certificate, trusting only the authorities it is given', async () => {
    const files = localCertificateFiles(directory);
    opensslCertificate('127.0.0.1', files);
    const server = createServer({ key: readFileSync(files.key), cert: readFileSync(files.certificate) }, (_request, response) => {
      response.end('0123456789abcdef0123456789abcdef\n');
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    try {
      const url = new URL(`https://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/plaingym-origin`);
      expect(await fetchOrigin(url, readFileSync(files.certificate))).toEqual({ status: 200, body: '0123456789abcdef0123456789abcdef\n' });
      const refused = await fetchOrigin(url).then(() => undefined, (error: unknown) => error);
      expect(requestProblem(refused)).toEqual({ kind: 'tls' });
    } finally { server.close(); }
  });

  it('names the kind of each failure', () => {
    expect(requestProblem(failure('ENOTFOUND'))).toEqual({ kind: 'dns' });
    expect(requestProblem(failure('EAI_AGAIN'))).toEqual({ kind: 'dns' });
    expect(requestProblem(failure('ECONNREFUSED'))).toEqual({ kind: 'connect' });
    expect(requestProblem(failure('ETIMEDOUT'))).toEqual({ kind: 'connect' });
    expect(requestProblem(failure('DEPTH_ZERO_SELF_SIGNED_CERT'))).toEqual({ kind: 'tls' });
    expect(requestProblem(failure('ERR_TLS_CERT_ALTNAME_INVALID'))).toEqual({ kind: 'tls' });
    expect(requestProblem(new Error('no code'))).toEqual({ kind: 'connect' });
  });

  it('says what to fix for each route', () => {
    const origin = new URL('https://gym.example.org');
    expect(originAdvice('tunnel', origin, { kind: 'dns' })).toMatch(/add a route for it to the tunnel \(a published application, also called a public hostname\) with the service URL http:\/\/caddy:8081/);
    expect(originAdvice('certificate', origin, { kind: 'dns' })).toMatch(/add an A record/);
    expect(originAdvice('certificate', origin, { kind: 'connect' })).toMatch(/Forward ports 80 and 443 .*mobile data/);
    expect(originAdvice('proxy', origin, { kind: 'connect' })).toMatch(/sends gym\.example\.org to http:\/\/localhost:8080 \(or the port you put in its place on the x-https line\)/);
    expect(originAdvice('proxy', origin, { kind: 'status', status: 301 })).toMatch(/over HTTP, not HTTPS, to http:\/\/localhost:8080/);
    expect(originAdvice('proxy', origin, { kind: 'tls' })).toMatch(/reverse proxy has no valid certificate/);
    expect(originAdvice('proxy', origin, { kind: 'status', status: 502 })).toMatch(/http:\/\/localhost:8080/);
    expect(originAdvice('tunnel', origin, { kind: 'status', status: 502 })).toMatch(/\(its published application or public hostname\) must have the service URL http:\/\/caddy:8081/);
    expect(originAdvice('certificate', origin, { kind: 'status', status: 403 })).toMatch(/CLOUDFLARE_ORIGIN_SECRET/);
    expect(originAdvice('certificate', origin, { kind: 'status', status: 301 })).toMatch(/Full \(strict\)/);
    expect(originAdvice('certificate', origin, { kind: 'elsewhere' })).toBe('https://gym.example.org answers, but from another server, not this install: point gym.example.org at this NAS');
    expect(originAdvice('local', new URL('https://192.168.1.20:8443'), { kind: 'connect' })).toMatch(/followed by :8443/);
  });

  it('passes the origin check only on this install\'s value', async () => {
    const origin = new URL('https://gym.example.org'), nonce = 'a'.repeat(32);
    const answers: (OriginAnswer | Error)[] = [failure('ENOTFOUND'), { status: 502, body: '' }, { status: 200, body: 'b'.repeat(32) }, { status: 200, body: `${nonce}\n` }];
    const fetch = vi.fn<FetchOrigin>(async () => { const next = answers.shift()!; if (next instanceof Error) throw next; return next; });
    const check = originCheck(origin, 'tunnel', nonce, undefined, fetch);
    expect(await check()).toMatch(/doesn't resolve yet/);
    expect(await check()).toMatch(/through the tunnel \(HTTP 502\)/);
    expect(await check()).toMatch(/from another server/);
    expect(await check()).toBeUndefined();
    expect(fetch).toHaveBeenCalledWith(new URL('https://gym.example.org/.well-known/plaingym-origin'), undefined);
  });

  it('reads whether setup is open or done', async () => {
    const origin = new URL('https://gym.example.org');
    const answer = (status: number, body = '') => vi.fn<FetchOrigin>(async () => ({ status, body }));
    expect(await setupState(origin, undefined, answer(200, '{"data":{"completed":false,"currentStep":1}}'))).toBe('open');
    expect(await setupState(origin, undefined, answer(200, '{"data":{"completed":true}}'))).toBe('complete');
    expect(await setupState(origin, undefined, answer(404))).toBe('complete');
    expect(await setupState(origin, undefined, answer(502))).toEqual({ status: 502 });
    expect(await setupState(origin, undefined, vi.fn<FetchOrigin>(async () => { throw failure('ECONNRESET'); }))).toBeUndefined();
  });
});

describe('the wait', () => {
  it('checks every ten seconds for two minutes, then each minute, logging the same advice at most once a minute', async () => {
    let clock = 0;
    const sleeps: number[] = [], log = vi.fn<(line: string) => void>();
    const advice = [...Array<string>(14).fill('A'), 'B', 'B', 'B', undefined];
    await waitUntil(async () => advice.shift(), log, { now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; } });
    expect(sleeps).toEqual([...Array<number>(12).fill(10_000), 60_000, 60_000, 60_000, 60_000, 60_000]);
    // A at 0, 60 s, 120 s and 180 s; B as soon as it changes, then each minute.
    expect(log.mock.calls.map(([line]) => line)).toEqual(['Not yet: A.', 'Not yet: A.', 'Not yet: A.', 'Not yet: A.', 'Not yet: B.', 'Not yet: B.', 'Not yet: B.']);
    expect(checkInterval(119_999)).toBe(10_000);
    expect(checkInterval(120_000)).toBe(60_000);
  });
});

describe('the setup link, once the gym\'s address reaches the install', () => {
  const secretFiles = (): NodeJS.ProcessEnv => Object.fromEntries(bootstrapSecrets.map(secret => [secret.file, join(directory, 'secrets', secret.name.toLowerCase())]));
  const io = () => {
    const out = { stdout: vi.fn<(line: string) => void>(), stderr: vi.fn<(line: string) => void>() };
    return { ...out, lines: () => out.stdout.mock.calls.map(([line]) => line), errors: () => out.stderr.mock.calls.map(([line]) => line) };
  };
  const instant = { now: () => 0, sleep: async () => {} };

  it('has the init withhold the link and make the check value', () => {
    const env: NodeJS.ProcessEnv = { ...secretFiles(),...routeEnv('tunnel', 'gym.example.org'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() }, out = io();
    expect(runInit({ root: true, chown: vi.fn() }, out, env)).toBe(0);
    const token = readFileSync(env.SETUP_TOKEN_FILE!, 'utf8');
    expect(out.lines().slice(-2)).toEqual([
      `generated PLAINGYM_ORIGIN_NONCE_FILE ${nonceFile()}`,
      'The setup link follows in the setup-link container\'s log once https://gym.example.org reaches this install',
    ]);
    expect(out.lines().join('\n')).not.toContain(token);
  });

  it('has the init refuse a wrong route before writing anything', () => {
    const env: NodeJS.ProcessEnv = { ...secretFiles(),...routeEnv('local', 'gym.example.org:8443'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() }, out = io();
    expect(runInit({ root: true, chown: vi.fn() }, out, env)).toBe(1);
    expect(out.errors()[0]).toMatch(/^Local test mode runs on the NAS's own address/);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('prints the link once the check value comes back and the app answers', async () => {
    const env: NodeJS.ProcessEnv = { ...secretFiles(),...routeEnv('proxy', 'gym.example.org'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    expect(runInit({ root: true, chown: vi.fn() }, io(), env)).toBe(0);
    const nonce = readFileSync(nonceFile(), 'utf8'), token = readFileSync(env.SETUP_TOKEN_FILE!, 'utf8');
    const answers: (OriginAnswer | Error)[] = [failure('ECONNREFUSED'), { status: 200, body: nonce }, { status: 502, body: '' }, { status: 200, body: '{"data":{"completed":false}}' }];
    const fetch = vi.fn<FetchOrigin>(async () => { const next = answers.shift()!; if (next instanceof Error) throw next; return next; });
    const out = io();
    expect(await runSetupLink(out, env, { ...instant, fetch })).toBe(0);
    expect(out.lines()).toEqual([
      `Waiting until https://gym.example.org reaches this install: https://gym.example.org/.well-known/plaingym-origin must answer ${nonce}`,
      expect.stringMatching(/^Not yet: Nothing answered at https:\/\/gym\.example\.org\. Forward port 443/),
      'Not yet: https://gym.example.org reaches this install, but the gym\'s app doesn\'t answer there yet (HTTP 502). It starts once the database is ready: read the app container\'s log.',
      'https://gym.example.org reaches this install.',
      `Setup link: https://gym.example.org/setup#token=${token}`,
    ]);
    expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(['/.well-known/plaingym-origin', '/.well-known/plaingym-origin', '/api/setup', '/api/setup']);
  });

  it('says where to sign in once setup is done', async () => {
    const env: NodeJS.ProcessEnv = { ...secretFiles(),...routeEnv('certificate', 'gym.example.org'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    expect(runInit({ root: true, chown: vi.fn() }, io(), env)).toBe(0);
    const nonce = readFileSync(nonceFile(), 'utf8'), out = io();
    const fetch = vi.fn<FetchOrigin>(async (url) => (url.pathname === '/api/setup' ? { status: 404, body: '' } : { status: 200, body: nonce }));
    expect(await runSetupLink(out, env, { ...instant, fetch })).toBe(0);
    expect(out.lines().at(-1)).toBe('https://gym.example.org reaches this install, and its setup is complete: sign in at https://gym.example.org/login');
    expect(out.lines().join('\n')).not.toContain('Setup link');
  });

  it('trusts local test mode\'s own certificate for the check', async () => {
    const makeCertificate: MakeCertificate = (_address, files) => { writeFileSync(files.certificate, 'certificate'); writeFileSync(files.key, 'key'); };
    const env: NodeJS.ProcessEnv = { ...secretFiles(),...routeEnv('local', '192.168.1.20:8443'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() };
    expect(runInit({ root: true, chown: vi.fn(), originFiles: { makeCertificate } }, io(), env)).toBe(0);
    const nonce = readFileSync(nonceFile(), 'utf8');
    const fetch = vi.fn<FetchOrigin>(async (url) => ({ status: 200, body: url.pathname === '/api/setup' ? '{"data":{"completed":false}}' : nonce }));
    expect(await runSetupLink(io(), env, { ...instant, fetch })).toBe(0);
    for (const [, ca] of fetch.mock.calls) expect(ca?.toString()).toBe('certificate');
  });

  it('refuses to start without a route or the init\'s files', async () => {
    const out = io();
    expect(await runSetupLink(out, { GYM_HOSTNAME: 'gym.example.org' }, instant)).toBe(1);
    expect(out.errors()).toEqual(['Set HTTPS_ROUTE to the route of the x-https line in use: certificate, tunnel, proxy or local']);
    const missing = io();
    expect(await runSetupLink(missing, { ...routeEnv('tunnel', 'gym.example.org'), PLAINGYM_ORIGIN_NONCE_FILE: nonceFile() }, instant)).toBe(1);
    expect(missing.errors()[0]).toMatch(/^PLAINGYM_ORIGIN_NONCE_FILE names a file that can't be read/);
  });
});
