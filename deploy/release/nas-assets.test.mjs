// SPDX-License-Identifier: AGPL-3.0-only
// The one-file Compose install's source and release assets (deploy/README.md, "The one-file Compose install"):
// deploy/compose.nas.yaml keeps every setting of compose.yaml's postgres, app and caddy services but the listed
// differences, and nas-assets.mjs pins every image by digest, writes the config files inline byte for byte, and zips
// the fallback the same way twice. The rendering checks run `docker compose config`, which starts nothing; without
// the Docker CLI they are skipped.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildNasAssets, configFiles, gitDeployFiles, nasListPath, nasManifestLines, pinImages, readNasList, readZip, writeZip } from './nas-assets.mjs';

const deploy = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repository = resolve(deploy, '..');
const installerFile = join(deploy, 'compose.yaml'), nasFile = join(deploy, 'compose.nas.yaml');
const read = (path) => { try { return readFileSync(join(deploy, path)); } catch { return undefined; } };
const digest = (character) => `sha256:${character.repeat(64)}`;
const appImage = `registry.example/plaingym/app:v1.2.3@${digest('a')}`;
const updaterImage = `registry.example/plaingym/updater:v1.2.3@${digest('b')}`;
const pins = { APP_IMAGE: appImage, UPDATER_IMAGE: updaterImage };
const secretDirectory = '/run/secrets/plaingym';
const docker = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', windowsHide: true });
const noCompose = docker.status === 0 ? false : 'needs the Docker CLI with Compose';

// The values both files require. Each is distinct, so a variable that reaches the wrong setting shows.
const values = {
  APP_IMAGE: 'plaingym:v0.0.0-test', UPDATER_IMAGE: 'plaingym-updater:v0.0.0-test', GYM_HOSTNAME: 'gym.example.test', ACME_EMAIL: 'owner@example.test',
  POSTGRES_PASSWORD: 'postgres-x', APP_PASSWORD: 'app-x', MAINTENANCE_PASSWORD: 'maintenance-x',
  APP_ENCRYPTION_KEY: 'encryption-x', AUTH_SECRET: 'auth-x', SETUP_TOKEN: 'token-x',
};

/** Renders compose files with only `values` (the caller's interpolated variables are left out), from deploy/. */
function render(files, env = values) {
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-config-'));
  try {
    const envFile = join(temporary, '.env');
    writeFileSync(envFile, Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(''));
    const used = new Set(files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map(([, name]) => name)));
    const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !used.has(key) && !key.startsWith('COMPOSE_')));
    const output = execFileSync('docker', ['compose', '--project-directory', deploy, '--env-file', envFile,
      ...files.flatMap((file) => ['-f', file]), 'config', '--format', 'json'],
    { encoding: 'utf8', env: clean, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    return JSON.parse(output);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
const stable = (value) => JSON.stringify(value, (_, item) => (item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item));
const same = (a, b) => stable(a) === stable(b);
const fileName = (name) => name.toLowerCase();

// The listed differences, each with its reason. Every other key of the three services must match compose.yaml's.
/** Variables whose value the NAS compose reads from the init's file instead (`<NAME>_FILE`). */
const fromFiles = {
  postgres: ['POSTGRES_PASSWORD', 'APP_PASSWORD', 'MAINTENANCE_PASSWORD'],
  app: ['APP_ENCRYPTION_KEY', 'AUTH_SECRET', 'SETUP_TOKEN', 'APP_PASSWORD', 'MAINTENANCE_PASSWORD'],
};
/** Variables the NAS compose leaves out: the image builds both URLs from the password files. */
const builtFromFiles = { app: ['DATABASE_URL', 'MAINTENANCE_DATABASE_URL'] };
/** Variables only the NAS compose sets: its updater service installs updates, so the app offers Update now. */
const nasOnly = { app: { UPDATER: 'sidecar' } };
/** Keys the NAS compose drops: Caddy's TCP buffer sysctls, which some NAS kernels refuse in a container. */
const dropped = { caddy: ['sysctls'] };
/** Keys the NAS compose sets to its own value: Caddy's memory limit, which bounds what the sysctls bounded. */
const ownValue = { caddy: ['mem_limit'] };
/** Keys only the NAS compose sets: Caddy's command reads the origin check's value from the init's file first. */
const added = { caddy: ['command'] };
/**
 * The HTTPS routes' settings (the x-https line), at the default route: the route for the Caddyfile, local test mode
 * off, and the origin check's value from its file instead of a variable.
 */
const routeEnvironment = { app: { LOCAL_TEST_MODE: '' }, caddy: { HTTPS_ROUTE: 'certificate' } };
const routeFromFile = { caddy: ['PLAINGYM_ORIGIN_NONCE'] };
/** Networks only the NAS compose has: Caddy's own with the tunnel's container. */
const addedNetworks = { caddy: ['tunnel'] };
/** Volumes the NAS compose adds, each read-only where a service reads it. */
const originDirectory = '/run/plaingym-origin';
const readsOrigin = ['caddy'];
/** Keys compared on their own below: the configs replace the bind-mounted files, the secrets volume, the init. */
const structural = ['environment', 'volumes', 'configs', 'depends_on', 'networks'];

/**
 * Every way the NAS compose's postgres, app and caddy services differ from compose.yaml's beyond the listed
 * differences, as `service.key` names. Empty when only the listed differences are there.
 */
function drift(installer, nas) {
  const found = [];
  for (const service of ['postgres', 'app', 'caddy']) {
    const left = installer.services[service], right = nas.services[service];
    if (!left || !right) { found.push(`${service} is missing`); continue; }
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) {
      if (structural.includes(key) || (ownValue[service] ?? []).includes(key)) continue;
      if ((dropped[service] ?? []).includes(key)) { if (key in right) found.push(`${service}.${key} is still set`); continue; }
      // Compose writes an unset command as null.
      if ((added[service] ?? []).includes(key)) { if ((left[key] ?? null) !== null || (right[key] ?? null) === null) found.push(`${service}.${key}`); continue; }
      if (!same(left[key], right[key])) found.push(`${service}.${key}`);
    }
    // Networks: compose.yaml's, plus the tunnel's for Caddy.
    const networks = { ...right.networks };
    for (const name of addedNetworks[service] ?? []) { if (!(name in networks)) found.push(`${service}.networks.${name}`); delete networks[name]; }
    if (!same(left.networks, networks)) found.push(`${service}.networks`);
    // Environment: equal, except each listed secret comes from its file, the two URLs are left to the image, the
    // HTTPS route's settings, and the variables only the NAS compose sets.
    const expected = { ...left.environment, ...routeEnvironment[service], ...nasOnly[service] };
    for (const name of [...builtFromFiles[service] ?? [], ...routeFromFile[service] ?? []]) delete expected[name];
    for (const name of fromFiles[service] ?? []) { delete expected[name]; expected[`${name}_FILE`] = `${secretDirectory}/${fileName(name)}`; }
    for (const name of new Set([...Object.keys(expected), ...Object.keys(right.environment ?? {})]))
      if (expected[name] !== right.environment?.[name]) found.push(`${service}.environment.${name}`);
    // Files: each file compose.yaml bind-mounts is a config at the same target, from the same file.
    const binds = (left.volumes ?? []).filter((volume) => volume.type === 'bind');
    const configs = (right.configs ?? []).map((config) => ({ target: config.target, file: nas.configs?.[config.source]?.file }));
    if (!same(binds.map((bind) => ({ target: bind.target, file: bind.source })), configs)) found.push(`${service}.configs`);
    if (binds.some((bind) => !bind.read_only)) found.push(`${service}.volumes (a bind-mounted file is writable)`);
    // Volumes: compose.yaml's other volumes, plus the secrets volume read-only where the service reads secrets and the
    // origin volume read-only where it reads the origin check's value.
    const named = (source) => (volume) => volume.type === 'volume' && volume.source === source;
    const readOnlyAt = (mounts, target) => mounts.length === 1 && mounts[0].target === target && mounts[0].read_only === true;
    const secrets = (right.volumes ?? []).filter(named('secrets')), origin = (right.volumes ?? []).filter(named('origin'));
    if (service in fromFiles ? !readOnlyAt(secrets, secretDirectory) : secrets.length) found.push(`${service}.volumes (secrets)`);
    if (readsOrigin.includes(service) ? !readOnlyAt(origin, originDirectory) : origin.length) found.push(`${service}.volumes (origin)`);
    if (!same((left.volumes ?? []).filter((volume) => volume.type !== 'bind'),
      (right.volumes ?? []).filter((volume) => !named('secrets')(volume) && !named('origin')(volume))))
      found.push(`${service}.volumes`);
    // Order: the init first wherever secrets are read; compose.yaml's own dependencies unchanged.
    const dependsOn = { ...right.depends_on };
    if (service in fromFiles) {
      if (dependsOn.init?.condition !== 'service_completed_successfully') found.push(`${service}.depends_on.init`);
      delete dependsOn.init;
    }
    if (!same(left.depends_on ?? {}, dependsOn)) found.push(`${service}.depends_on`);
  }
  return found;
}

test('the NAS compose keeps compose.yaml\'s postgres, app and caddy settings but the listed differences', { skip: noCompose }, () => {
  const installer = render([installerFile]), nas = render([nasFile]);
  assert.deepEqual(drift(installer, nas), []);
  // The listed differences are real ones, so the list never outgrows the file.
  assert.ok(installer.services.caddy.sysctls, 'compose.yaml keeps Caddy\'s sysctls');
  assert.ok(Number(nas.services.caddy.mem_limit) > Number(installer.services.caddy.mem_limit), 'the NAS compose gives Caddy a larger limit');
  assert.equal(installer.services.app.environment.DATABASE_URL, `postgres://app:${values.APP_PASSWORD}@postgres:5432/plaingym`);
  for (const [service, names] of Object.entries(fromFiles))
    for (const name of names) assert.equal(installer.services[service].environment[name], values[name]);
  assert.ok(installer.services.caddy.environment.PLAINGYM_ORIGIN_NONCE !== undefined, 'compose.yaml gives Caddy the origin check\'s value as a variable');
  assert.equal(installer.services.caddy.environment.HTTPS_ROUTE, undefined, 'compose.yaml keeps the Caddyfile\'s default route');
  assert.deepEqual(Object.keys(nas.configs).sort(), ['caddyfile', 'roles']);
  assert.equal(installer.services.app.environment.UPDATER, undefined, 'compose.yaml\'s installs update through update.sh on the host');
  // Top level: the same networks plus the tunnel's and the updater's own, and the volumes plus the secrets volume
  // (compose.yaml's own init declares it too) and the origin volume.
  assert.ok(same(installer.networks, without(without(nas.networks, 'tunnel'), 'updater')));
  // Any setting on Caddy's network, even a default one, makes Compose recreate it in an install that takes the new file,
  // and an update that starts the app alone then leaves it stopped (deploy/README.md, "IPv4 and IPv6").
  const { name: webName, ipam = {}, ...webSettings } = installer.networks.web;
  assert.deepEqual([webName, ipam, webSettings], [`${installer.name}_web`, {}, {}], 'the web network has no settings');
  assert.equal(installer.networks.database.internal, true, 'the database\'s network is internal');
  assert.deepEqual(Object.keys(installer.services.postgres.networks), ['database'], 'PostgreSQL is on no published network');
  assert.ok('tunnel' in nas.networks && !nas.networks.tunnel?.internal, 'the tunnel\'s network reaches Cloudflare');
  assert.equal(nas.networks.updater.internal, undefined, 'the updater downloads release manifests');
  assert.deepEqual(Object.keys(nas.volumes).sort(), [...new Set([...Object.keys(installer.volumes), 'secrets', 'origin'])].sort());
});

test('a shared setting that drifts fails the comparison', { skip: noCompose }, () => {
  const source = readFileSync(nasFile, 'utf8');
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-drift-'));
  try {
    const installer = render([installerFile]);
    for (const [from, to, expected] of [
      ['      - max_connections=20\n', '      - max_connections=30\n', ['postgres.command']],
      ['    mem_limit: ${APP_MEMORY_LIMIT:-512m}\n    pids_limit: 128\n    tmpfs: ["/tmp:size=32m,mode=1777,noexec,nosuid"]\n    environment:\n      NODE_ENV',
        '    mem_limit: ${APP_MEMORY_LIMIT:-768m}\n    pids_limit: 128\n    tmpfs: ["/tmp:size=32m,mode=1777,noexec,nosuid"]\n    environment:\n      NODE_ENV', ['app.mem_limit']],
      ['      TRUST_PROXY: "true"\n', '      TRUST_PROXY: "false"\n', ['app.environment.TRUST_PROXY']],
      ['POSTGRES_PASSWORD_FILE.\n      APP_ENCRYPTION_KEY_FILE: *app_encryption_key_file\n', 'POSTGRES_PASSWORD_FILE.\n', ['app.environment.APP_ENCRYPTION_KEY_FILE']],
      ['      CADDY_ACCESS_LOG: ${CADDY_ACCESS_LOG:-discard}\n', '      CADDY_ACCESS_LOG: stderr\n', ['caddy.environment.CADDY_ACCESS_LOG']],
      ['"${HTTPS_PORT:-443}:443"]', '"${HTTPS_PORT:-8443}:443"]', ['caddy.ports']],
      ['      LOCAL_TEST_MODE: *local_test_mode\n', '      LOCAL_TEST_MODE: "true"\n', ['app.environment.LOCAL_TEST_MODE']],
      ['      - origin:/run/plaingym-origin:ro\n    configs:', '      - origin:/run/plaingym-origin\n    configs:', ['caddy.volumes (origin)']],
      ['    logging: *logging\n    networks: [web, tunnel]\n', '    logging: *logging\n    networks: [web]\n', ['caddy.networks.tunnel']],
      ['    networks: [database, web]\n', '    networks: [database, web, tunnel]\n', ['app.networks']],
      ['        target: /etc/caddy/Caddyfile\n', '        target: /etc/caddy/Caddyfile.nas\n', ['caddy.configs']],
      ['      - pgdata:/var/lib/postgresql\n', '      - pgdata:/var/lib/postgresql/data\n', ['postgres.volumes']],
      ['      - secrets:/run/secrets/plaingym:ro\n    depends_on:\n      init: {condition: service_completed_successfully}\n      postgres',
        '      - secrets:/run/secrets/plaingym\n    depends_on:\n      init: {condition: service_completed_successfully}\n      postgres', ['app.volumes (secrets)']],
      ['    depends_on:\n      init: {condition: service_completed_successfully}\n    logging: *logging\n    networks: [database]\n',
        '    logging: *logging\n    networks: [database]\n', ['postgres.depends_on.init']],
    ]) {
      assert.equal(source.split(from).length, 2, `the drift case needs ${JSON.stringify(from.slice(0, 60))} once`);
      const changed = join(temporary, 'compose.nas.yaml');
      writeFileSync(changed, source.replace(from, to));
      assert.deepEqual(drift(installer, render([changed])), expected);
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('the init makes the secrets the services read, hardened and offline, before either starts', { skip: noCompose }, () => {
  const { services } = render([nasFile]);
  const init = services.init;
  assert.equal(init.image, services.app.image, 'the init is a command in the app image');
  assert.deepEqual(init.command, ['gym-app', 'init']);
  assert.equal(init.user, '0');
  assert.equal(init.network_mode, 'none');
  assert.equal(init.read_only, true);
  assert.deepEqual(init.cap_drop, ['ALL']);
  assert.deepEqual([...init.cap_add].sort(), ['CHOWN', 'DAC_OVERRIDE']);
  assert.deepEqual(init.security_opt, ['no-new-privileges:true']);
  assert.equal(init.restart, 'no');
  assert.equal(init.ports, undefined);
  // The secrets volume and the origin volume, which holds the origin check's value and local test mode's certificate.
  assert.deepEqual(init.volumes.map(({ source, target, read_only }) => ({ source, target, read_only })), [
    { source: 'secrets', target: secretDirectory, read_only: undefined },
    { source: 'origin', target: originDirectory, read_only: undefined },
  ], 'the init writes both volumes');
  const names = ['POSTGRES_PASSWORD', 'APP_PASSWORD', 'MAINTENANCE_PASSWORD', 'APP_ENCRYPTION_KEY', 'AUTH_SECRET', 'SETUP_TOKEN'];
  assert.deepEqual(init.environment, {
    GYM_HOSTNAME: values.GYM_HOSTNAME, PUBLIC_ORIGIN: '',
    ...Object.fromEntries(names.map((name) => [`${name}_FILE`, `${secretDirectory}/${fileName(name)}`])),
    HTTPS_ROUTE: 'certificate', PLAINGYM_ORIGIN_NONCE_FILE: `${originDirectory}/nonce`,
  });
  // The app's node user can't read PostgreSQL's own password file, and a start that names it refuses.
  assert.equal(services.app.environment.POSTGRES_PASSWORD_FILE, undefined);
  for (const service of ['postgres', 'app', 'caddy', 'init', 'setup-link'])
    for (const name of names) assert.equal(services[service].environment?.[name], undefined, `${service} gets ${name} only as a file`);
  // Only the two fill-in values: with either missing, Compose refuses and names the line to fill in.
  for (const missing of ['GYM_HOSTNAME', 'ACME_EMAIL'])
    assert.throws(() => render([nasFile], without(values, missing)), new RegExp(`${missing} is missing a value: Fill in your`));
  assert.ok(render([nasFile], { APP_IMAGE: values.APP_IMAGE, UPDATER_IMAGE: values.UPDATER_IMAGE, GYM_HOSTNAME: 'gym.example.test', ACME_EMAIL: 'owner@example.test' }));
});

test('only the updater holds the Docker socket, publishing nothing and sharing no network with the app', { skip: noCompose }, () => {
  const { services } = render([nasFile]);
  const socket = (service) => (services[service].volumes ?? []).filter((volume) => /docker\.sock/.test(`${volume.source} ${volume.target}`));
  for (const service of Object.keys(services))
    if (service !== 'updater') assert.deepEqual(socket(service), [], `${service} mounts no Docker socket`);
  const updater = services.updater;
  assert.deepEqual(socket('updater').map((volume) => [volume.type, volume.target]), [['bind', '/var/run/docker.sock']]);
  assert.match(socket('updater')[0].source, /[\\/]var[\\/]run[\\/]docker\.sock$/);
  // The project folder is the install folder update.sh works in.
  assert.deepEqual(updater.volumes.filter((volume) => volume.target === '/install').map((volume) => [volume.type, volume.source]), [['bind', deploy]]);
  assert.equal(updater.volumes.length, 2);
  assert.equal(updater.ports, undefined);
  assert.equal(updater.expose, undefined);
  assert.deepEqual(Object.keys(updater.networks), ['updater']);
  for (const { services: each } of [render([nasFile]), renderRoute('tunnel')])
    for (const [name, service] of Object.entries(each))
      if (name !== 'updater') assert.ok(!Object.keys(service.networks ?? {}).includes('updater'), `${name} isn't on the updater's network`);
  assert.deepEqual(updater.cap_drop, ['ALL']);
  assert.deepEqual([...updater.cap_add].sort(), ['CHOWN', 'DAC_OVERRIDE', 'FOWNER']);
  assert.deepEqual(updater.security_opt, ['no-new-privileges:true']);
  assert.equal(updater.privileged, undefined);
  // Its schedule alone: no secret and no setting of the app's.
  assert.deepEqual(updater.environment, { UPDATER_REQUEST_SECONDS: '300', UPDATER_PATCH_SECONDS: '3600' });
  assert.equal(updater.image, values.UPDATER_IMAGE);
  assert.equal(services.app.environment.UPDATER, 'sidecar');
});

/** The x-https lines of the NAS compose, and the source with only the named route's line in use. */
const routeLines = (source) => source.split('\n').filter((line) => /^#?x-https: /.test(line));
const routeOf = (line) => /&https_route (\w+)/.exec(line)?.[1];
function withRoute(source, route) {
  return source.split('\n').map((line) => (/^#?x-https: /.test(line)
    ? `${routeOf(line) === route ? '' : '#'}${line.replace(/^#/, '')}` : line)).join('\n');
}
/** Renders the NAS compose with one route's line in use, from a copy beside nothing (the configs come from deploy/). */
function renderRoute(route, env = values) {
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-route-'));
  try {
    const file = join(temporary, 'compose.nas.yaml');
    writeFileSync(file, withRoute(readFileSync(nasFile, 'utf8'), route));
    return render([file], env);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
const ports = (service) => (service.ports ?? []).map(({ host_ip, published, target }) => `${host_ip ? `${host_ip}:` : ''}${published}:${target}`);

test('four x-https lines name the Caddyfile\'s four routes, with Caddy\'s own certificate in use', () => {
  const lines = routeLines(readFileSync(nasFile, 'utf8'));
  assert.deepEqual(lines.map(routeOf), ['certificate', 'tunnel', 'proxy', 'local']);
  assert.deepEqual(lines.filter((line) => !line.startsWith('#')).map(routeOf), ['certificate']);
  // Every line sets the same four anchors, so switching lines leaves nothing undefined.
  for (const line of lines) assert.deepEqual([...line.matchAll(/&(\w+)/g)].map(([, name]) => name), ['https_route', 'caddy_ports', 'tunnel_profiles', 'local_test_mode']);
  const caddyfile = read('Caddyfile').toString('utf8');
  assert.deepEqual([...caddyfile.matchAll(/^\(route-(\w+)\) \{$/gm)].map(([, route]) => route).sort(), lines.map(routeOf).sort());
  assert.match(caddyfile, /^import route-\{\$HTTPS_ROUTE:certificate\}$/m, 'an install without HTTPS_ROUTE keeps Caddy\'s own certificate');
});

test('each route publishes only its own ports, and only the tunnel route runs the tunnel', { skip: noCompose }, () => {
  const expected = {
    certificate: { ports: ['80:80', '443:443'], tunnel: false, localTestMode: '' },
    tunnel: { ports: [], tunnel: true, localTestMode: '' },
    // On the NAS itself only: its reverse proxy is the one way in.
    proxy: { ports: ['127.0.0.1:8080:8080'], tunnel: false, localTestMode: '' },
    local: { ports: ['8443:8443'], tunnel: false, localTestMode: 'true' },
  };
  for (const [route, want] of Object.entries(expected)) {
    const { services } = renderRoute(route);
    assert.deepEqual(ports(services.caddy), want.ports, route);
    assert.equal('tunnel' in services, want.tunnel, route);
    assert.equal(services.app.environment.LOCAL_TEST_MODE, want.localTestMode, route);
    for (const name of ['init', 'caddy', 'setup-link']) assert.equal(services[name].environment.HTTPS_ROUTE, route, `${route}: ${name}`);
    for (const [name, service] of Object.entries(services)) if (name !== 'caddy') assert.deepEqual(ports(service), [], `${route}: ${name} publishes nothing`);
  }
  assert.deepEqual(ports(renderRoute('proxy', { ...values, PROXY_PORT: '18080' }).services.caddy), ['127.0.0.1:18080:8080']);
  assert.deepEqual(ports(renderRoute('certificate', { ...values, HTTP_PORT: '8080', HTTPS_PORT: '8443' }).services.caddy), ['8080:80', '8443:443']);
});

test('the tunnel\'s container is pinned and hardened, and its network holds only Caddy', { skip: noCompose }, () => {
  const { services } = renderRoute('tunnel', { ...values, TUNNEL_TOKEN: 'tunnel-x' });
  const tunnel = services.tunnel;
  // The same pattern the Image scan's infrastructure job checks the pin against before it scans it.
  assert.match(tunnel.image, /^cloudflare\/cloudflared:[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,3}@sha256:[a-f0-9]{64}$/);
  assert.deepEqual(tunnel.command, ['tunnel', 'run']);
  assert.deepEqual(tunnel.environment, { TUNNEL_TOKEN: 'tunnel-x' });
  assert.equal(tunnel.read_only, true);
  assert.deepEqual(tunnel.cap_drop, ['ALL']);
  assert.equal(tunnel.cap_add, undefined);
  assert.deepEqual(tunnel.security_opt, ['no-new-privileges:true']);
  assert.deepEqual(tunnel.volumes ?? [], []);
  assert.deepEqual(Object.keys(tunnel.networks), ['tunnel']);
  for (const [name, service] of Object.entries(services))
    assert.equal('tunnel' in (service.networks ?? {}), ['caddy', 'tunnel'].includes(name), `${name} on the tunnel's network`);
  // The token goes to the tunnel only.
  for (const [name, service] of Object.entries(services)) if (name !== 'tunnel') assert.equal(service.environment?.TUNNEL_TOKEN, undefined, name);
});

test('the setup-link service reads only the setup token and the origin check, as the app image\'s own user', { skip: noCompose }, () => {
  const { services } = render([nasFile]);
  const link = services['setup-link'];
  assert.equal(link.image, services.app.image);
  assert.deepEqual(link.command, ['gym-app', 'init', '--setup-link']);
  assert.equal(link.user, undefined);
  assert.equal(link.restart, 'no');
  assert.equal(link.read_only, true);
  assert.deepEqual(link.cap_drop, ['ALL']);
  assert.equal(link.cap_add, undefined);
  assert.deepEqual(link.security_opt, ['no-new-privileges:true']);
  assert.deepEqual(link.environment, {
    GYM_HOSTNAME: values.GYM_HOSTNAME, PUBLIC_ORIGIN: '', HTTPS_ROUTE: 'certificate',
    SETUP_TOKEN_FILE: `${secretDirectory}/setup_token`, PLAINGYM_ORIGIN_NONCE_FILE: `${originDirectory}/nonce`,
  });
  assert.deepEqual(link.volumes.map(({ source, target, read_only }) => ({ source, target, read_only })), [
    { source: 'secrets', target: secretDirectory, read_only: true },
    { source: 'origin', target: originDirectory, read_only: true },
  ]);
  assert.deepEqual(Object.keys(link.networks), ['web']);
  assert.equal(link.depends_on.init.condition, 'service_completed_successfully');
  assert.equal(link.depends_on.caddy.condition, 'service_started');
  // Its own cheap health check, not the app server's, so it reports healthy while it waits.
  assert.deepEqual(link.healthcheck.test, ['CMD', 'true']);
  assert.notEqual(link.healthcheck.disable, true);
  // Caddy runs its image's own command once it has read the origin check's value from the init's file.
  const [shell, flag, script] = services.caddy.command;
  assert.deepEqual([shell, flag], ['sh', '-c']);
  assert.ok(script.includes(`cat ${originDirectory}/nonce`), script);
  assert.ok(script.endsWith('exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile'), script);
});

test('the asset list is one list of named assets built from deploy/', () => {
  const list = readNasList(read(nasListPath).toString('utf8'));
  assert.deepEqual(list, [
    { name: 'compose.yaml', kind: 'compose', source: 'compose.nas.yaml' },
    { name: 'compose-files.zip', kind: 'zip', source: 'compose.nas.yaml' },
    { name: 'synology-install.sh', kind: 'file', source: 'synology-install.sh' },
  ]);
  for (const asset of list) assert.ok(read(asset.source), `deploy/${asset.source} exists`);
  assert.throws(() => readNasList('# only a comment\n  # and an indented one\n'), /lists no assets/);
  assert.throws(() => readNasList('setup.sh script setup.sh\n'), /Invalid release\/nas-assets\.txt line/);
  assert.throws(() => buildNasAssets({ read: (path) => (path === nasListPath ? undefined : read(path)), pins: {}, time: 1_765_000_000 }),
    /deploy\/release\/nas-assets\.txt is missing/);
});

test('the compose asset pins every image by digest and writes the config files inline, byte for byte', { skip: noCompose }, () => {
  const assets = buildNasAssets({ read, pins, time: 1_765_000_000 });
  const text = assets.get('compose.yaml').toString('utf8');
  const images = [...text.matchAll(/^\s+image:\s*(\S+)\s*$/gm)].map(([, image]) => image);
  assert.equal(images.length, 7);
  for (const image of images) assert.match(image, /@sha256:[a-f0-9]{64}\}?$/);
  // The app's and the updater's image read their variable first, so the install's .env keeps the installed version.
  assert.deepEqual(images.filter((image) => image.startsWith('$')).sort(),
    [`\${APP_IMAGE:-${appImage}}`, `\${APP_IMAGE:-${appImage}}`, `\${APP_IMAGE:-${appImage}}`, `\${UPDATER_IMAGE:-${updaterImage}}`]);
  assert.doesNotMatch(text, /\$\{[A-Z_]+_IMAGE:\?/);
  assert.deepEqual(configFiles(text, 'the asset'), []);
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-asset-'));
  try {
    // Rendered on its own, in an empty folder: nothing beside it, APP_IMAGE and UPDATER_IMAGE unset.
    writeFileSync(join(temporary, 'compose.yaml'), assets.get('compose.yaml'));
    const unpinned = without(without(values, 'APP_IMAGE'), 'UPDATER_IMAGE');
    const asset = render([join(temporary, 'compose.yaml')], unpinned);
    assert.equal(asset.services.updater.image, updaterImage);
    // The version the updater installed, from .env beside it: the app, the init and the setup-link service start it,
    // nothing else changes.
    const installed = `registry.example/plaingym/app:v1.3.0@${digest('c')}`;
    const updated = render([join(temporary, 'compose.yaml')], { ...unpinned, APP_IMAGE: installed });
    const appServices = ['app', 'init', 'setup-link'];
    for (const service of appServices) assert.equal(updated.services[service].image, installed, service);
    const others = (services) => Object.fromEntries(Object.entries(services).filter(([name]) => !appServices.includes(name)));
    assert.ok(same(others(updated.services), others(asset.services)));
    // Compose's own output writes a `$` as `$$` again; the config files hold no `$$` of their own.
    for (const [name, path] of [['caddyfile', 'Caddyfile'], ['roles', 'postgres/01-roles.sh']]) {
      assert.ok(!read(path).toString('utf8').includes('$$'));
      assert.equal(asset.configs[name].content.replaceAll('$$', '$'), read(path).toString('utf8'), `${path} inline`);
      assert.equal(asset.configs[name].file, undefined);
    }
    const source = render([nasFile], { ...values, ...pins });
    assert.equal(asset.services.app.image, appImage);
    assert.equal(asset.services.init.image, appImage);
    // Apart from the configs' form, the asset is the source.
    assert.ok(same(asset.services, source.services));
    assert.ok(same(asset.volumes, source.volumes) && same(asset.networks, source.networks));
    assert.equal(asset.services.postgres.image, render([installerFile]).services.postgres.image);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('the zip holds the pinned source beside its config files, and is the same every time', () => {
  const build = () => buildNasAssets({ read, pins, time: 1_765_000_000 });
  const first = build(), second = build();
  assert.ok(first.get('compose-files.zip').equals(second.get('compose-files.zip')));
  assert.ok(first.get('compose.yaml').equals(second.get('compose.yaml')));
  const entries = readZip(first.get('compose-files.zip'));
  assert.deepEqual([...entries.keys()], ['compose.yaml', 'Caddyfile', 'postgres/', 'postgres/01-roles.sh']);
  assert.equal(entries.get('compose.yaml').data.toString('utf8'), pinImages(read('compose.nas.yaml').toString('utf8'), pins, 'source'));
  assert.ok(entries.get('Caddyfile').data.equals(read('Caddyfile')));
  assert.ok(entries.get('postgres/01-roles.sh').data.equals(read('postgres/01-roles.sh')));
  assert.equal(entries.get('compose.yaml').mode, 0o100644);
  assert.equal(entries.get('postgres/').mode, 0o40755);
  // Another time gives other bytes; the manifest lines name each asset with its SHA-256, in list order.
  assert.ok(!buildNasAssets({ read, pins, time: 1_765_000_002 }).get('compose-files.zip').equals(first.get('compose-files.zip')));
  const lines = nasManifestLines(first);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^nas\.compose\.yaml=sha256:[a-f0-9]{64}$/);
  assert.match(lines[1], /^nas\.compose-files\.zip=sha256:[a-f0-9]{64}$/);
  assert.match(lines[2], /^nas\.synology-install\.sh=sha256:[a-f0-9]{64}$/);
});

test('an image without a digest, an unused pin or an unusable config file builds nothing', () => {
  const source = read('compose.nas.yaml').toString('utf8');
  const build = (text, given = pins, files = {}) => buildNasAssets({
    read: (path) => (path === 'compose.nas.yaml' ? Buffer.from(text) : files[path] ?? read(path)), pins: given, time: 1_765_000_000 });
  assert.throws(() => build(source, {}), /\$\{APP_IMAGE:\?set an explicit version or digest\}, which is not pinned by digest/);
  assert.throws(() => build(source, { APP_IMAGE: appImage }), /\$\{UPDATER_IMAGE:\?set an explicit version or digest\}, which is not pinned by digest/);
  assert.throws(() => build(source, { ...pins, APP_IMAGE: 'registry.example/plaingym/app:v1.2.3' }), /Invalid pin/);
  assert.throws(() => build(source, { ...pins, OTHER_IMAGE: appImage }), /no image \$\{OTHER_IMAGE\} to pin/);
  assert.throws(() => build(source.replace('    image: caddy:2.11.9-alpine@', '    image: caddy:2.11.9-alpine\n    x-was: ')), /caddy:2\.11\.9-alpine, which is not pinned/);
  assert.throws(() => build(source.replace('file: ./Caddyfile', 'file: ./Missing')), /names the config file Missing, which deploy\/ lacks/);
  assert.throws(() => build(source.replace('file: ./Caddyfile', 'file: ../Caddyfile')), /is not a \.\/ path inside deploy/);
  assert.throws(() => build(source, undefined, { Caddyfile: Buffer.from('a\r\nb\n') }), /LF line ends/);
  assert.throws(() => build(source, undefined, { Caddyfile: Buffer.from('a\n\n') }), /exactly one line end/);
  assert.throws(() => build(source, undefined, { Caddyfile: Buffer.from('  a\n') }), /must not start with white space/);
  // A file asset is its source as it is: a new line in the list is all a new asset needs.
  const extended = `${read(nasListPath).toString('utf8')}setup.sh file postgres/01-roles.sh\n`;
  const listed = buildNasAssets({ read: (path) => (path === nasListPath ? Buffer.from(extended) : read(path)), pins, time: 1_765_000_000 });
  assert.deepEqual([...listed.keys()], ['compose.yaml', 'compose-files.zip', 'synology-install.sh', 'setup.sh']);
  assert.ok(listed.get('setup.sh').equals(read('postgres/01-roles.sh')));
  assert.ok(listed.get('synology-install.sh').equals(read('synology-install.sh')));
  assert.match(nasManifestLines(listed)[3], /^nas\.setup\.sh=sha256:[a-f0-9]{64}$/);
  assert.throws(() => writeZip([{ name: '../x', data: Buffer.from('x') }], 1_765_000_000), /Invalid zip entry name/);
  // No asset may take the name of another asset of the release, which would fail only when the release is created.
  for (const name of ['bootstrap.sh', 'release-manifest.txt', 'release-manifest.txt.sig', 'plaingym-deploy-v1.2.3.tar.gz']) {
    const clashing = `${read(nasListPath).toString('utf8')}${name} file postgres/01-roles.sh\n`;
    assert.throws(() => buildNasAssets({ read: (path) => (path === nasListPath ? Buffer.from(clashing) : read(path)), pins, time: 1_765_000_000 }),
      { message: `The asset name ${name} is another release asset's.` });
  }
});

test('the command reads nothing only for a path the commit lacks, and stops with git\'s message on any other failure', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-git-'));
  const git = (...args) => execFileSync('git', ['-C', temporary, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init', '--quiet');
    mkdirSync(join(temporary, 'deploy/release'), { recursive: true });
    writeFileSync(join(temporary, 'deploy/release/nas-assets.txt'), 'compose.yaml compose compose.nas.yaml\n');
    writeFileSync(join(temporary, 'deploy/kept.txt'), 'kept\n');
    writeFileSync(join(temporary, 'deploy/lost.txt'), 'lost\n');
    git('add', 'deploy');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--quiet', '--no-gpg-sign', '-m', 'deploy', '--date', '2026-01-02T03:04:05Z');
    const revision = git('rev-parse', 'HEAD');
    const files = gitDeployFiles(temporary, revision);
    assert.equal(files.time, Number(git('show', '-s', '--format=%ct', revision)));
    assert.equal(files.read('kept.txt')?.toString('utf8'), 'kept\n');
    assert.equal(files.read('release/nas-assets.txt')?.toString('utf8'), 'compose.yaml compose compose.nas.yaml\n');
    assert.equal(files.read('compose.nas.yaml'), undefined);
    assert.throws(() => buildNasAssets({ read: files.read, pins, time: files.time }), { message: 'deploy/compose.nas.yaml is missing.' });
    // A folder is no file: it is refused, not read as git's listing of it.
    assert.throws(() => files.read('release'), { message: 'deploy/release is not a file.' });
    // An object the repository lacks, as in a partial clone: git's own error, not a missing file.
    const lost = git('rev-parse', `${revision}:deploy/lost.txt`);
    const object = join(temporary, '.git/objects', lost.slice(0, 2), lost.slice(2));
    chmodSync(object, 0o644);
    rmSync(object);
    assert.throws(() => files.read('lost.txt'), /^Error: git show \S+ failed: \S/);
    // A commit the repository lacks, as in a shallow clone.
    assert.throws(() => gitDeployFiles(temporary, '0'.repeat(40)), /^Error: git show -s --format=%ct 0{40} failed: \S/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('the command builds the committed source, the same bytes as the module, and prints the manifest lines', () => {
  const revision = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const committed = spawnSync('git', ['-C', repository, 'cat-file', '-e', `${revision}:deploy/compose.nas.yaml`]);
  if (committed.status !== 0) return;
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-command-'));
  try {
    const out = join(temporary, 'out');
    const printed = execFileSync(process.execPath, [join(deploy, 'release/nas-assets.mjs'), '--revision', revision,
      '--pin', `APP_IMAGE=${appImage}`, '--pin', `UPDATER_IMAGE=${updaterImage}`, '--out', out], { encoding: 'utf8' });
    const time = Number(execFileSync('git', ['-C', repository, 'show', '-s', '--format=%ct', revision], { encoding: 'utf8' }).trim());
    const fromGit = (path) => { try { return execFileSync('git', ['-C', repository, 'show', `${revision}:deploy/${path}`]); } catch { return undefined; } };
    const expected = buildNasAssets({ read: fromGit, pins, time });
    assert.equal(printed, `${nasManifestLines(expected).join('\n')}\n`);
    for (const [name, bytes] of expected) assert.ok(readFileSync(join(out, name)).equals(bytes), name);
    const refused = spawnSync(process.execPath, [join(deploy, 'release/nas-assets.mjs'), '--revision', revision, '--out', join(temporary, 'none')], { encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /which is not pinned by digest/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('the Synology install script trusts the release keys and repository, and fills in the lines the compose file has', () => {
  const script = read('synology-install.sh').toString('utf8');
  const keyBody = (path) => read(path).toString('utf8').replace(/-----[A-Z ]+-----|\s/g, '');
  const field = (name) => {
    const lines = script.split('\n').filter((line) => line.startsWith(`${name}=`));
    assert.equal(lines.length, 1, `the script has one ${name} line`);
    return lines[0].slice(name.length + 1);
  };
  assert.equal(field('release_key'), keyBody('release-signing.pem'));
  assert.equal(field('prerelease_key'), keyBody('prerelease-signing.pem'));
  assert.notEqual(field('release_key'), field('prerelease_key'));
  assert.equal(field('release_site'), 'https://github.com');
  assert.ok(read('install.sh').toString('utf8').split('\n').includes(`repository=${field('release_repository')}`), 'the installer\'s repository');
  // The owner's values: each empty but the route and the folder, so a copy filled in by nobody refuses to run.
  assert.deepEqual(['GYM_HOSTNAME', 'ACME_EMAIL', 'HTTPS_ROUTE', 'TUNNEL_TOKEN', 'PROJECT_FOLDER', 'RELEASE'].map(field),
    ['""', '""', '"local"', '""', '"/volume1/docker/plaingym"', '""']);
  // Every route it offers is one x-https line of the compose file, and the three value lines it fills in are there.
  const source = read('compose.nas.yaml').toString('utf8').split('\n');
  for (const route of ['local', 'tunnel', 'proxy', 'certificate']) {
    assert.ok(script.includes(`local|tunnel|proxy|certificate) ;;`), 'the script offers the four routes');
    assert.equal(source.filter((line) => /^#?x-https: /.test(line) && line.includes(`[&https_route ${route},`)).length, 1, route);
  }
  for (const [key, anchor] of [['x-gym-hostname', 'gym_hostname'], ['x-acme-email', 'acme_email'], ['x-tunnel-token', 'tunnel_token']])
    assert.equal(source.filter((line) => line.startsWith(`${key}: &${anchor} "`) && line.endsWith('"')).length, 1, key);
  assert.ok(script.endsWith('\nmain "$@"\n'), 'the script runs only once it has been read whole');
});
