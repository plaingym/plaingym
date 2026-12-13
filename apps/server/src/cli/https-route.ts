// SPDX-License-Identifier: AGPL-3.0-only
// The HTTPS routes of the one-file Compose install (deploy/compose.nas.yaml, docs/install-nas.md), for `gym-app init`:
// the route and address checks, the origin check's value, local test mode's certificate, and the check that the gym's
// address reaches this install before the setup link is printed.
import { execFileSync } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { dirname, join } from 'node:path';

/** `HTTPS_ROUTE`, the compose file's x-https line: Caddy's own certificate, a Cloudflare Tunnel, the NAS's proxy, a test. */
export const httpsRoutes = ['certificate', 'tunnel', 'proxy', 'local'] as const;
export type HttpsRoute = (typeof httpsRoutes)[number];

/** A route, address or file the init can't use; the message says what to change. */
export class RouteError extends Error {}

/** The install's origin as the app builds it: `PUBLIC_ORIGIN`, else `https://` and `GYM_HOSTNAME`. */
export function installOrigin(env: NodeJS.ProcessEnv): URL {
  const value = env.PUBLIC_ORIGIN || (env.GYM_HOSTNAME ? `https://${env.GYM_HOSTNAME}` : '');
  if (!value) throw new RouteError('Set GYM_HOSTNAME or PUBLIC_ORIGIN to print the setup link');
  try { return new URL(value); } catch { throw new RouteError(`The gym's address ${JSON.stringify(value.slice(0, 80))} is not a valid address`); }
}

// The NAS's own network: private IPv4 ranges and IPv6 unique local addresses.
const localNetworks = new BlockList();
for (const [base, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) localNetworks.addSubnet(base, prefix, 'ipv4');
localNetworks.addSubnet('fc00::', 7, 'ipv6');
/** The address part of an origin's host, without IPv6 brackets. */
const bareHost = (origin: URL) => origin.hostname.replace(/^\[(.*)\]$/, '$1');

/**
 * The route `HTTPS_ROUTE` names and the origin, once the gym's address suits the route; undefined when `HTTPS_ROUTE`
 * is unset (an installer install). Local test mode never has a public hostname: it takes only an address on the NAS's
 * own network with a port. Every other route takes a name without a port.
 */
export function checkRoute(env: NodeJS.ProcessEnv): { route: HttpsRoute; origin: URL } | undefined {
  const value = env.HTTPS_ROUTE;
  if (!value) return undefined;
  if (!(httpsRoutes as readonly string[]).includes(value))
    throw new RouteError(`HTTPS_ROUTE is ${JSON.stringify(value.slice(0, 40))}: it must be certificate, tunnel, proxy or local (the x-https line in use in compose.yaml)`);
  const route = value as HttpsRoute, origin = installOrigin(env), host = bareHost(origin), version = isIP(host);
  if (origin.protocol !== 'https:') throw new RouteError(`The gym's address must start with https:// (${origin.origin})`);
  // Caddy serves GYM_HOSTNAME, so an address set apart from it would be checked and certified in its place.
  if (env.PUBLIC_ORIGIN && env.GYM_HOSTNAME && installOrigin({ GYM_HOSTNAME: env.GYM_HOSTNAME }).origin !== origin.origin)
    throw new RouteError(`PUBLIC_ORIGIN is ${origin.origin}, but Caddy serves the x-gym-hostname line's address, ${env.GYM_HOSTNAME.slice(0, 80)}: leave PUBLIC_ORIGIN empty`);
  if (route === 'local') {
    // The local x-https line publishes port 8443 only.
    if (origin.port !== '8443' || !version || !localNetworks.check(host, version === 6 ? 'ipv6' : 'ipv4'))
      throw new RouteError(`Local test mode runs on the NAS's own address on your network followed by :8443, such as 192.168.1.20:8443, on the x-gym-hostname line; ${origin.host} isn't one. A public name takes one of the other routes`);
  } else if (origin.port || version) {
    throw new RouteError(`With the ${route} route, the x-gym-hostname line takes the gym's name alone, such as gym.example.org, without a port or an IP address; it holds ${origin.host}`);
  }
  return { route, origin };
}

const nonceShape = /^[0-9a-f]{32}$/;
const day = 24 * 60 * 60 * 1000;

/** Writes a file that holds no secret whole beside its target, then moves it into place, replacing any before it. */
function replaceFile(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.${randomBytes(6).toString('hex')}.partial`;
  try {
    writeFileSync(partial, content, { mode });
    chmodSync(partial, mode);
    renameSync(partial, path);
  } finally { rmSync(partial, { force: true }); }
}

/** This install's origin check value, from the init's file. */
export function readNonce(path: string | undefined): string {
  if (!path) throw new RouteError('Set PLAINGYM_ORIGIN_NONCE_FILE to the file the init writes');
  let value: string;
  try { value = readFileSync(path, 'utf8').trim(); } catch { throw new RouteError(`PLAINGYM_ORIGIN_NONCE_FILE names a file that can't be read: ${path}. Start the project again so the init makes it`); }
  if (!nonceShape.test(value)) throw new RouteError(`PLAINGYM_ORIGIN_NONCE_FILE names a file that holds no check value: ${path}. Start the project again so the init makes it`);
  return value;
}

/** Local test mode's certificate and key, beside the origin check's value (deploy/Caddyfile reads both). */
export const localCertificateFiles = (directory: string) => ({ certificate: join(directory, 'local-test.crt'), key: join(directory, 'local-test.key') });
export type LocalCertificateFiles = ReturnType<typeof localCertificateFiles>;
/** Makes a certificate for one IP address and its key, at the two paths. */
export type MakeCertificate = (address: string, files: LocalCertificateFiles) => void;

/**
 * A self-signed certificate for the NAS's address with OpenSSL, valid for 397 days (the longest some browsers accept), so
 * a browser warns about it once and the setup link's check can trust it. The key is readable by root only (Caddy).
 */
export const opensslCertificate: MakeCertificate = (address, files) => {
  if (!isIP(address)) throw new RouteError(`Not an IP address: ${address}`);
  const suffix = `.${randomBytes(6).toString('hex')}.partial`, config = files.certificate + suffix + '.cnf';
  const key = files.key + suffix, certificate = files.certificate + suffix;
  try {
    writeFileSync(config, ['[req]', 'distinguished_name = name', 'prompt = no', 'x509_extensions = server', '[name]',
      'CN = PlainGym test install', '[server]', `subjectAltName = IP:${address}`, 'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature', 'extendedKeyUsage = serverAuth', ''].join('\n'), { mode: 0o600 });
    execFileSync('openssl', ['req', '-x509', '-config', config, '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '397', '-keyout', key, '-out', certificate], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 });
    chmodSync(key, 0o600);
    chmodSync(certificate, 0o644);
    renameSync(key, files.key);
    renameSync(certificate, files.certificate);
  } finally {
    for (const path of [config, key, certificate]) rmSync(path, { force: true });
  }
};

/**
 * Whether local test mode's certificate can be kept: it names the address, has 30 days left and matches the key beside
 * it (a start stopped between the two renames leaves a new key beside the old certificate).
 */
function certificateKept(files: LocalCertificateFiles, address: string, now: Date): boolean {
  try {
    const certificate = new X509Certificate(readFileSync(files.certificate));
    const key = createPrivateKey(readFileSync(files.key));
    return certificate.checkIP(address) !== undefined && Date.parse(certificate.validTo) - now.getTime() > 30 * day && certificate.checkPrivateKey(key);
  } catch { return false; }
}

/** Whether the origin check's file holds a value. */
function nonceKept(path: string): boolean {
  try { return nonceShape.test(readFileSync(path, 'utf8').trim()); } catch { return false; }
}

export interface OriginFileOptions {
  readonly now?: () => Date;
  readonly makeCertificate?: MakeCertificate;
  /** Makes the directory and takes its init lock before any file is written, returning the release (`gym-app init`'s). */
  readonly lock?: (directory: string) => () => void;
}

/**
 * With `PLAINGYM_ORIGIN_NONCE_FILE` set: keeps the origin check's value, or makes a new random one (it is no secret, so
 * a damaged file is replaced), and in local test mode keeps or makes the certificate beside it. One line each. When
 * something is to be made, it checks again and makes it under the directory's lock, so two inits at once never pair
 * one's certificate with the other's key.
 */
export function initOriginFiles(env: NodeJS.ProcessEnv, checked: ReturnType<typeof checkRoute>, options: OriginFileOptions = {}): string[] {
  const path = env.PLAINGYM_ORIGIN_NONCE_FILE;
  if (!path) return [];
  const directory = dirname(path), files = localCertificateFiles(directory), now = (options.now ?? (() => new Date()))();
  const address = checked?.route === 'local' ? bareHost(checked.origin) : undefined;
  const kept = () => nonceKept(path) && (address === undefined || certificateKept(files, address, now));
  const release = kept() ? undefined : options.lock?.(directory);
  try {
    const lines: string[] = [];
    if (nonceKept(path)) lines.push(`kept PLAINGYM_ORIGIN_NONCE_FILE ${path}`);
    else {
      replaceFile(path, randomBytes(16).toString('hex'), 0o644);
      lines.push(`generated PLAINGYM_ORIGIN_NONCE_FILE ${path}`);
    }
    if (address === undefined) return lines;
    if (certificateKept(files, address, now)) lines.push(`kept the local test certificate for ${address} ${files.certificate}`);
    else {
      (options.makeCertificate ?? opensslCertificate)(address, files);
      lines.push(`made the local test certificate for ${address} ${files.certificate}`);
    }
    return lines;
  } finally { release?.(); }
}

/** One answer from the gym's address. */
export interface OriginAnswer { readonly status: number; readonly body: string }
/** A GET through the address; `ca` replaces the usual certificate authorities (local test mode's own certificate). */
export type FetchOrigin = (url: URL, ca?: Buffer) => Promise<OriginAnswer>;

/** A GET over HTTPS that verifies the certificate, follows no redirect and reads at most 4 KiB. */
export const fetchOrigin: FetchOrigin = (url, ca) => new Promise((resolve, reject) => {
  const sent = request(url, { method: 'GET', agent: false, timeout: 10_000, headers: { accept: 'text/plain' }, ...(ca ? { ca } : {}) }, (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => { if (body.length < 4096) body += chunk; });
    response.on('end', () => resolve({ status: response.statusCode ?? 0, body: body.slice(0, 4096) }));
    response.on('error', reject);
  });
  sent.on('timeout', () => sent.destroy(Object.assign(new Error('The request timed out'), { code: 'ETIMEDOUT' })));
  sent.on('error', reject);
  sent.end();
});

/** Why the gym's address didn't answer with this install's value. */
export type OriginProblem =
  | { readonly kind: 'dns' } | { readonly kind: 'connect' } | { readonly kind: 'tls' }
  | { readonly kind: 'status'; readonly status: number }
  | { readonly kind: 'elsewhere' };

const dnsCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'ENODATA']);
/** The kind of a failed request, from its error code. */
export function requestProblem(error: unknown): OriginProblem {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && dnsCodes.has(code)) return { kind: 'dns' };
  if (typeof code === 'string' && (code === 'EPROTO' || /^(?:ERR_TLS|ERR_SSL|ERR_OSSL|CERT_|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH)/.test(code)))
    return { kind: 'tls' };
  return { kind: 'connect' };
}

/** The proxy route's port on the NAS: 8080 unless the owner changed it on the x-https line (docs/install-nas.md). */
const proxyTarget = 'http://localhost:8080 (or the port you put in its place on the x-https line)';
const loopback = ' If the gym opens on a phone using mobile data, only this network can\'t reach its own public address: see "If something goes wrong" in docs/install-nas.md';

/** What to fix, for the owner, by route. */
export function originAdvice(route: HttpsRoute, origin: URL, problem: OriginProblem): string {
  const name = origin.host, site = origin.origin;
  if (problem.kind === 'dns') return route === 'tunnel'
    ? `${name} doesn't resolve yet. In Cloudflare, add a route for it to the tunnel (a published application, also called a public hostname) with the service URL http://caddy:8081, which also creates its DNS record`
    : `${name} doesn't resolve yet. In your domain's DNS, add an A record for it with your internet connection's public IPv4 address`;
  if (problem.kind === 'connect') {
    if (route === 'local') return `Nothing answered at ${site}. On the x-gym-hostname line, give the NAS's own address on your network (the one you open its settings with) followed by :8443, and read the caddy container's log`;
    if (route === 'tunnel') return `Nothing answered at ${site}. Read the tunnel container's log, and check the token on the x-tunnel-token line`;
    if (route === 'proxy') return `Nothing answered at ${site}. Forward port 443 in your router to the NAS, and give the NAS's reverse proxy a rule that sends ${name} to ${proxyTarget}.${loopback}`;
    return `Nothing answered at ${site}. Forward ports 80 and 443 in your router to the NAS (to the ports on the x-https line, if you changed them), and read the caddy container's log.${loopback}`;
  }
  if (problem.kind === 'tls') {
    if (route === 'proxy') return `The NAS's reverse proxy has no valid certificate for ${name}. Give its rule a certificate for this name, such as one from Let's Encrypt`;
    if (route === 'tunnel') return `${site} has no valid certificate. In Cloudflare, check the SSL/TLS settings of ${name}`;
    if (route === 'local') return `The certificate at ${site} isn't this install's. Check that the address on the x-gym-hostname line is this NAS's, and start the project again`;
    return `${site} has no valid certificate yet. Caddy gets one once the certificate authority reaches ${name} on ports 80 and 443: read the caddy container's log`;
  }
  if (problem.kind === 'elsewhere') return `${site} answers, but from another server, not this install: point ${name} at this NAS`;
  const { status } = problem;
  if (status === 403) return `${site} refused the check (HTTP 403). With CLOUDFLARE_ORIGIN_SECRET set, Caddy refuses requests without the header a Cloudflare rule adds, and a Cloudflare security setting can refuse it too (docs/cloudflare.md)`;
  if (status >= 300 && status < 400) return `${site} answered with a redirect (HTTP ${status}). ${route === 'proxy'
    ? `The NAS's reverse proxy rule must send requests over HTTP, not HTTPS, to ${proxyTarget}`
    : 'Behind Cloudflare, use SSL/TLS Full (strict), not Flexible, and check its redirect rules'}`;
  if (status >= 500 && route === 'tunnel') return `Cloudflare couldn't reach the gym through the tunnel (HTTP ${status}). The tunnel's route for ${name} (its published application or public hostname) must have the service URL http://caddy:8081; read the tunnel container's log`;
  if (status >= 500 && route === 'proxy') return `The NAS's reverse proxy couldn't reach the gym (HTTP ${status}). Its rule for ${name} must send requests to ${proxyTarget}`;
  return `${site} answered HTTP ${status}, not this install's check value: point ${name} at this NAS, and read the caddy container's log`;
}

/** A check that answers what to fix, or undefined once it passes. */
export type Check = () => Promise<string | undefined>;

/** The origin check through the gym's address: it passes once the answer is this install's value. */
export function originCheck(origin: URL, route: HttpsRoute, nonce: string, ca: Buffer | undefined, fetch: FetchOrigin = fetchOrigin): Check {
  const url = new URL('/.well-known/plaingym-origin', origin);
  return async () => {
    let problem: OriginProblem | undefined;
    try {
      const answer = await fetch(url, ca);
      if (answer.status !== 200) problem = { kind: 'status', status: answer.status };
      else if (answer.body.trim() !== nonce) problem = { kind: 'elsewhere' };
    } catch (error) { problem = requestProblem(error); }
    return problem && originAdvice(route, origin, problem);
  };
}

/** Whether the gym's setup is open or done, through the gym's address; undefined while the app doesn't answer. */
export type SetupState = 'open' | 'complete';
export async function setupState(origin: URL, ca: Buffer | undefined, fetch: FetchOrigin = fetchOrigin): Promise<SetupState | { status: number } | undefined> {
  let answer: OriginAnswer;
  try { answer = await fetch(new URL('/api/setup', origin), ca); } catch { return undefined; }
  if (answer.status === 404) return 'complete';
  if (answer.status !== 200) return { status: answer.status };
  try { return (JSON.parse(answer.body) as { data?: { completed?: unknown } }).data?.completed === true ? 'complete' : 'open'; } catch { return 'open'; }
}

export interface WaitOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Every ten seconds in the first two minutes after the start, while Caddy and the app get ready; then each minute. */
export const checkInterval = (elapsed: number) => (elapsed < 120_000 ? 10_000 : 60_000);

/**
 * Runs the check until it passes. Its advice is logged when it changes, and at most once a minute while it stays the
 * same, so the log shows what to fix without filling up.
 */
export async function waitUntil(check: Check, log: (line: string) => void, options: WaitOptions = {}): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const start = now();
  let logged: { text: string; at: number } | undefined;
  for (;;) {
    const text = await check();
    if (text === undefined) return;
    const at = now();
    if (!logged || logged.text !== text || at - logged.at >= 60_000) {
      log(`Not yet: ${text}.`);
      logged = { text, at };
    }
    await sleep(checkInterval(at - start));
  }
}
