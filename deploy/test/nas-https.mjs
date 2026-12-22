// SPDX-License-Identifier: AGPL-3.0-only
// The one-file Compose install's four HTTPS routes (docs/install-nas.md, "HTTPS"; deploy/README.md, "HTTPS routes") on
// a plain Docker host, one stack per route, each with stand-ins for what CI can't reach:
//   certificate  Caddy's local certificate authority for gym.localhost stands in for ACME (nas-stack.mjs).
//   proxy        A Caddy on the host's network stands in for the NAS's reverse proxy: it holds a test certificate for
//                gym.localhost, appends the visitor to X-Forwarded-For as DSM's does, and sends requests to
//                http://localhost:8080.
//   tunnel       A Caddy in the tunnel container's place stands in for cloudflared and Cloudflare's edge: it holds the
//                test certificate, writes CF-Connecting-IP from the connection, and sends requests to http://caddy:8081.
//   local        This machine's own private address with :8443, and the certificate the init made for it.
// In each route the setup-link service prints the link only once the gym's address reaches the install (the proxy and
// tunnel routes start their stand-in only after it has logged what to fix), the link's token reaches setup, and the
// access log keeps its cuts. A visitor that forges X-Forwarded-For, X-Real-IP or CF-Connecting-IP still meets the rate
// limit of its own address, while a request from another address (the setup-link service run again) is let through.
// Only local test mode reports a test install.
//
//   node deploy/test/nas-https.mjs IMAGE UPDATER_IMAGE | --assets DIR     (as nas-install.mjs)
//
// Needs Docker with Compose 2.23.1 or later, OpenSSL, a private IPv4 address, and ports 80, 443, 8080 and 8443 free on
// this machine; removes its stacks, volumes, stand-ins, registry and tags.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import {
  buildAssets, caddyImage, certificateOverride, cleanups, docker, fillIn, options, pause, project, request, run, runTest, setupLinkLog,
  loopbackOnly, startFirst, temporary, waitForPorts, waitForSetupLink, waitHealthy, writeOverride,
} from './nas-stack.mjs';

const hostname = 'gym.localhost', email = 'test@example.org';
// Low enough to reach quickly, high enough for the checks before it.
const limit = 30;
const cloudflared = /^ {4}image: (cloudflare\/cloudflared:\S+@sha256:[a-f0-9]{64})$/m;

/** This machine's private IPv4 address on its own network, as a NAS has one. */
function privateAddress() {
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (/^(?:lo|docker|br-|veth)/.test(name)) continue;
    for (const entry of entries ?? [])
      if (entry.family === 'IPv4' && !entry.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(entry.address)) return entry.address;
  }
  return assert.fail('This machine has no private IPv4 address for local test mode.');
}

/**
 * A throwaway certificate for gym.localhost that the stand-ins serve and the requests trust, beside their Caddyfiles.
 * The stand-in in the tunnel's place keeps that container's hardening (no DAC_OVERRIDE), so all of it is world-readable.
 */
function standInFiles(route, caddyfiles) {
  const directory = join(temporary, `stand-in-${route}`);
  mkdirSync(directory);
  const config = join(directory, 'openssl.cnf');
  writeFileSync(config, ['[req]', 'distinguished_name = name', 'prompt = no', 'x509_extensions = server', '[name]', `CN = ${hostname}`,
    '[server]', `subjectAltName = DNS:${hostname}`, 'basicConstraints = critical,CA:FALSE', 'keyUsage = critical,digitalSignature',
    'extendedKeyUsage = serverAuth', ''].join('\n'));
  execFileSync('openssl', ['req', '-x509', '-config', config, '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
    '-keyout', join(directory, 'test.key'), '-out', join(directory, 'test.crt')], { ...options, stdio: ['ignore', 'ignore', 'pipe'] });
  for (const [name, text] of Object.entries(caddyfiles)) writeFileSync(join(directory, name), text);
  chmodSync(directory, 0o755);
  for (const name of ['test.key', 'test.crt', ...Object.keys(caddyfiles)]) chmodSync(join(directory, name), 0o644);
  return { directory, ca: readFileSync(join(directory, 'test.crt')) };
}

/** The address `host-gateway` gives a container, where the setup-link service reaches the machine's own network. */
const bridgeGateway = () => docker(['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}']).trim();

/** A stand-in's Caddyfile: the test certificate for gym.localhost on 443, and the visitor appended to X-Forwarded-For. */
const standIn = (upstream, extra = [], bind = []) => ['{', '\tadmin off', '\tauto_https disable_redirects', '}', `https://${hostname}:443 {`,
  ...(bind.length ? [`\tbind ${bind.join(' ')}`] : []),
  '\ttls /stand-in/test.crt /stand-in/test.key', `\treverse_proxy ${upstream} {`, '\t\ttrusted_proxies 0.0.0.0/0 ::/0',
  ...extra.map((line) => `\t\t${line}`), '\t}', '}', ''].join('\n');

/** Waits until the setup-link service has logged what to fix, and checks it printed no link. */
async function waitForAdvice(stack, since) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const lines = setupLinkLog(stack, since);
    assert.ok(!lines.some((line) => line.startsWith('Setup link:')), `the setup-link service printed a link before the address reached the install:\n${lines.join('\n')}`);
    const advice = lines.find((line) => line.startsWith('Not yet: '));
    if (advice) return advice;
    if (Date.now() > deadline) assert.fail(`The setup-link service logged nothing to fix within two minutes:\n${lines.join('\n')}`);
    await pause(2000);
  }
}

/** Requests forging every address header, until the limit refuses one; returns how many it took. */
async function forgeUntilRefused(at) {
  // A minute's window can end during the loop, so twice the limit and a little more.
  for (let sent = 1; sent <= 2 * limit + 2; sent += 1) {
    const forged = `198.51.100.${sent}`;
    const answer = await at('/api/setup', { headers: { 'x-forwarded-for': forged, 'x-real-ip': forged, 'cf-connecting-ip': forged } });
    if (answer.status === 429) return sent;
    assert.equal(answer.status, 200, `request ${sent}`);
  }
  return assert.fail(`${2 * limit + 2} requests with forged addresses were never limited: a header set the visitor's address`);
}

/**
 * A visitor that forges its address meets its own address's limit, and while it is refused, another address gets
 * through: the setup-link service run again, which needs /api/setup to answer before it prints the link.
 */
async function checkAddresses(stack, at, origin, token) {
  for (let attempt = 1; ; attempt += 1) {
    const sent = await forgeUntilRefused(at);
    const other = stack.attempt(['run', '--rm', '--no-deps', '-T', 'setup-link'], { timeout: 120_000 });
    assert.equal(other.status, 0, `the setup-link service run again from another address:\n${other.stdout}${other.stderr}`);
    assert.ok(other.stdout.split('\n').some((line) => line.trim() === `Setup link: ${origin}/setup#token=${token}`), `another address got the link:\n${other.stdout}`);
    // Still refused afterwards, so the other address went through while this one was refused (the window can only
    // have ended in between; then once more).
    const forged = '203.0.113.9';
    const again = await at('/api/setup', { headers: { 'x-forwarded-for': forged, 'x-real-ip': forged, 'cf-connecting-ip': forged } });
    if (again.status === 429) return sent;
    assert.ok(attempt < 2, 'the forged requests\' address was let through again twice; the window can\'t have ended both times');
  }
}

async function checkRoute(route, text, lan) {
  const host = route === 'local' ? `${lan}:8443` : hostname, origin = `https://${host}`;
  const folder = join(temporary, route);
  mkdirSync(folder);
  writeFileSync(join(folder, 'compose.yaml'), fillIn(text, { hostname: host, email, route }));
  const caddy = caddyImage(text);
  // The limit, and the access log on, in every route.
  const overrides = [writeOverride(`${route}-settings`, {
    services: { app: { environment: { RATE_LIMIT_PER_MINUTE: String(limit) } }, caddy: { environment: { CADDY_ACCESS_LOG: 'stderr' } } },
  })];
  let files;
  if (route === 'certificate') overrides.push(certificateOverride(caddy, hostname));
  if (route === 'proxy' || route === 'tunnel') {
    files = standInFiles(route, route === 'proxy'
      // On the machine's network: where 443 is held on another loopback address, on the two addresses its visitors use.
      ? { 'stand-in.Caddyfile': standIn('127.0.0.1:8080', [], loopbackOnly ? ['127.0.0.1', bridgeGateway()] : []) }
      : { 'stand-in.Caddyfile': standIn('caddy:8081', ['header_up CF-Connecting-IP {remote_host}']) });
    const mount = `${files.directory}:/stand-in:ro`;
    const trusting = { environment: { NODE_EXTRA_CA_CERTS: '/stand-in/test.crt' }, volumes: [mount] };
    // The NAS's proxy listens on the NAS itself; the tunnel's stand-in, in the tunnel's place, also answers for the
    // gym's name on the network the setup-link service is on.
    overrides.push(writeOverride(route, route === 'proxy'
      ? { services: { 'setup-link': { ...trusting, extra_hosts: [`${hostname}:host-gateway`] } } }
      : {
        services: {
          tunnel: {
            image: caddy, entrypoint: ['caddy'], command: ['run', '--config', '/stand-in/stand-in.Caddyfile', '--adapter', 'caddyfile'],
            cap_add: ['NET_BIND_SERVICE'], tmpfs: ['/data', '/config'], ports: [loopbackOnly ? '127.0.0.1:443:443' : '443:443'], volumes: [mount],
            networks: { tunnel: {}, web: { aliases: [hostname] } },
          },
          'setup-link': trusting,
        },
      }));
  }
  const stack = project(folder, `plaingym-nas-${route}-${run}`, overrides);
  const since = new Date(Date.now() - 1000).toISOString();
  if (route === 'proxy' || route === 'tunnel') {
    // The proxy route publishes the plain HTTP port here; in the tunnel route Caddy publishes nothing.
    await startFirst(stack, ['up', '-d', 'init', 'postgres', 'app', 'caddy', 'setup-link'], route === 'proxy' ? [8080] : []);
    console.log(`${route}: before the way in, the setup-link service logged "${await waitForAdvice(stack, since)}"`);
    if (route === 'tunnel') await startFirst(stack, ['up', '-d', 'tunnel'], [443], ['rm', '--stop', '--force', 'tunnel']);
    else {
      await waitForPorts([443]);
      const name = `plaingym-nas-dsm-${run}`;
      cleanups.push(() => spawnSync('docker', ['rm', '-f', '-v', name], options));
      docker(['run', '-d', '--name', name, '--network', 'host', '-v', `${files.directory}:/stand-in:ro`, caddy,
        'caddy', 'run', '--config', '/stand-in/stand-in.Caddyfile', '--adapter', 'caddyfile']);
    }
  } else await startFirst(stack, ['up', '-d'], route === 'local' ? [8443] : [80, 443]);
  const { token } = await waitForSetupLink(stack, origin, since);
  await waitHealthy(stack);
  console.log(`${route}: the setup-link service printed the link once ${origin} reached the install.`);

  // Requests from this machine, as a visitor: to the stand-in on 443 for the proxy and tunnel routes, to Caddy itself
  // for the others.
  let ca = files?.ca;
  if (route === 'certificate') {
    const copy = join(temporary, 'certificate-root.crt');
    docker(['cp', `${stack.container('caddy')}:/data/caddy/pki/authorities/local/root.crt`, copy]);
    ca = readFileSync(copy);
  }
  if (route === 'local') ca = Buffer.from(stack.compose(['exec', '-T', 'caddy', 'cat', '/run/plaingym-origin/local-test.crt']));
  const at = (path, extra = {}) => request(route === 'local'
    ? { address: lan, port: 8443, host, ca, path, ...extra }
    : { port: 443, host, servername: hostname, ca, path, ...extra });
  const page = await at('/setup', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  if (route !== 'local') assert.match(page.headers['strict-transport-security'] ?? '', /max-age=/, `${route}: HSTS`);
  assert.equal((await at('/api/setup')).status, 200);
  assert.equal((await at('/api/setup/start', { method: 'POST', body: { choice: 'fresh' } })).status, 403);
  assert.equal((await at('/api/setup/start', { method: 'POST', body: { choice: 'fresh' }, headers: { 'x-setup-token': token } })).status, 200);
  // The test-install banner's flag, told to everyone once the gym has its owner (the wizard reads it from then on): on
  // in local test mode only.
  const owner = { name: 'Gym Owner', email, password: randomBytes(12).toString('hex') };
  assert.equal((await at('/api/setup/owner', { method: 'POST', body: owner, headers: { 'x-setup-token': token } })).status, 200, `${route}: the owner's account`);
  const bootstrap = await at('/api/auth/bootstrap');
  assert.equal(bootstrap.status, 200, `${route}: the bootstrap`);
  assert.equal(JSON.parse(bootstrap.body).data.testInstall === true, route === 'local', `${route}: testInstall`);
  // The access log keeps its cuts: no signed-link token, query string or setup token.
  const secret = randomBytes(24).toString('hex');
  await at(`/l/${secret}?q=${secret}`);
  const log = stack.compose(['logs', '--no-color', 'caddy']);
  assert.match(log, /"uri":"\/l\/"/, `${route}: the access log is on`);
  for (const value of [secret, token]) assert.ok(!log.includes(value), `${route}: the access log cuts every token`);

  const sent = await checkAddresses(stack, at, origin, token);
  console.log(`${route}: forged address headers were refused after ${sent} requests, while another address got through.`);

  // The plain HTTP listeners are out of a visitor's reach.
  if (route === 'proxy') {
    assert.equal(stack.compose(['port', 'caddy', '8080']).trim(), '127.0.0.1:8080', 'the plain HTTP port is on the NAS itself only');
    await assert.rejects(request({ protocol: http, address: lan, port: 8080, host, path: '/' }), { code: 'ECONNREFUSED' });
  }
  if (route === 'tunnel') {
    assert.equal(docker(['inspect', '-f', '{{json .NetworkSettings.Ports}}', stack.container('caddy')]).includes('HostPort'), false, 'Caddy publishes nothing');
    await assert.rejects(request({ protocol: http, address: lan, port: 8081, host, path: '/' }), { code: 'ECONNREFUSED' });
  }
  stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
  if (route === 'proxy') docker(['rm', '-f', '-v', `plaingym-nas-dsm-${run}`]);
}

await runTest(async () => {
  const assets = await buildAssets(process.argv.slice(2), 'Usage: node deploy/test/nas-https.mjs IMAGE UPDATER_IMAGE | --assets DIR');
  const text = readFileSync(join(assets, 'compose.yaml'), 'utf8');
  // The tunnel's own image: pinned, pullable, and runs here (the stand-in takes its place below).
  const tunnelImage = cloudflared.exec(text)?.[1];
  assert.ok(tunnelImage, 'the asset pins the cloudflared image by digest');
  cleanups.push(() => spawnSync('docker', ['image', 'rm', tunnelImage], options));
  docker(['pull', '--quiet', tunnelImage]);
  assert.match(docker(['run', '--rm', '--network', 'none', tunnelImage, '--version']), /cloudflared version/);
  const lan = privateAddress();
  for (const route of ['certificate', 'proxy', 'tunnel', 'local']) await checkRoute(route, text, lan);
  console.log('PASS: every HTTPS route prints the setup link only once the address reaches the install, reaches setup and keeps the access log\'s cuts; no forged header sets the visitor\'s address; only local test mode reports a test install.');
});
