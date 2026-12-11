// SPDX-License-Identifier: AGPL-3.0-only
// The one-file Compose install's source and release assets (deploy/README.md, "The one-file Compose install"):
// deploy/compose.nas.yaml keeps every setting of compose.yaml's postgres, app and caddy services but the listed
// differences, and nas-assets.mjs pins every image by digest, writes the config files inline byte for byte, and zips
// the fallback the same way twice. The rendering checks run `docker compose config`, which starts nothing; without
// the Docker CLI they are skipped.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildNasAssets, configFiles, nasListPath, nasManifestLines, pinImages, readNasList, readZip, writeZip } from './nas-assets.mjs';

const deploy = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repository = resolve(deploy, '..');
const installerFile = join(deploy, 'compose.yaml'), nasFile = join(deploy, 'compose.nas.yaml');
const read = (path) => { try { return readFileSync(join(deploy, path)); } catch { return undefined; } };
const digest = (character) => `sha256:${character.repeat(64)}`;
const appImage = `registry.example/plaingym/app:v1.2.3@${digest('a')}`;
const secretDirectory = '/run/secrets/plaingym';
const docker = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', windowsHide: true });
const noCompose = docker.status === 0 ? false : 'needs the Docker CLI with Compose';

// The values both files require. Each is distinct, so a variable that reaches the wrong setting shows.
const values = {
  APP_IMAGE: 'plaingym:v0.0.0-test', GYM_HOSTNAME: 'gym.example.test', ACME_EMAIL: 'owner@example.test',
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
/** Keys the NAS compose drops: Caddy's TCP buffer sysctls, which some NAS kernels refuse in a container. */
const dropped = { caddy: ['sysctls'] };
/** Keys the NAS compose sets to its own value: Caddy's memory limit, which bounds what the sysctls bounded. */
const ownValue = { caddy: ['mem_limit'] };
/** Keys compared on their own below: the configs replace the bind-mounted files, the secrets volume, the init. */
const structural = ['environment', 'volumes', 'configs', 'depends_on'];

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
      if (!same(left[key], right[key])) found.push(`${service}.${key}`);
    }
    // Environment: equal, except each listed secret comes from its file and the two URLs are left to the image.
    const expected = { ...left.environment };
    for (const name of builtFromFiles[service] ?? []) delete expected[name];
    for (const name of fromFiles[service] ?? []) { delete expected[name]; expected[`${name}_FILE`] = `${secretDirectory}/${fileName(name)}`; }
    for (const name of new Set([...Object.keys(expected), ...Object.keys(right.environment ?? {})]))
      if (expected[name] !== right.environment?.[name]) found.push(`${service}.environment.${name}`);
    // Files: each file compose.yaml bind-mounts is a config at the same target, from the same file.
    const binds = (left.volumes ?? []).filter((volume) => volume.type === 'bind');
    const configs = (right.configs ?? []).map((config) => ({ target: config.target, file: nas.configs?.[config.source]?.file }));
    if (!same(binds.map((bind) => ({ target: bind.target, file: bind.source })), configs)) found.push(`${service}.configs`);
    if (binds.some((bind) => !bind.read_only)) found.push(`${service}.volumes (a bind-mounted file is writable)`);
    // Volumes: compose.yaml's other volumes, plus the secrets volume read-only where the service reads secrets.
    const isSecrets = (volume) => volume.type === 'volume' && volume.source === 'secrets';
    const secrets = (right.volumes ?? []).filter(isSecrets);
    const readsSecrets = secrets.length === 1 && secrets[0].target === secretDirectory && secrets[0].read_only === true;
    if (service in fromFiles ? !readsSecrets : secrets.length) found.push(`${service}.volumes (secrets)`);
    if (!same((left.volumes ?? []).filter((volume) => volume.type !== 'bind'), (right.volumes ?? []).filter((volume) => !isSecrets(volume))))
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
  assert.deepEqual(Object.keys(nas.configs).sort(), ['caddyfile', 'roles']);
  // Top level: the same networks, and the volumes plus the secrets volume (compose.yaml's own init declares it too).
  assert.ok(same(installer.networks, nas.networks));
  assert.deepEqual(Object.keys(nas.volumes).sort(), [...new Set([...Object.keys(installer.volumes), 'secrets'])].sort());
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
      ['      - "${HTTPS_PORT:-443}:443"\n', '      - "${HTTPS_PORT:-8443}:443"\n', ['caddy.ports']],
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
  assert.equal(init.volumes.length, 1);
  assert.equal(init.volumes[0].source, 'secrets');
  assert.equal(init.volumes[0].target, secretDirectory);
  assert.ok(!init.volumes[0].read_only, 'the init writes the secrets volume');
  const names = ['POSTGRES_PASSWORD', 'APP_PASSWORD', 'MAINTENANCE_PASSWORD', 'APP_ENCRYPTION_KEY', 'AUTH_SECRET', 'SETUP_TOKEN'];
  assert.deepEqual(init.environment, {
    GYM_HOSTNAME: values.GYM_HOSTNAME, PUBLIC_ORIGIN: '',
    ...Object.fromEntries(names.map((name) => [`${name}_FILE`, `${secretDirectory}/${fileName(name)}`])),
  });
  // The app's node user can't read PostgreSQL's own password file, and a start that names it refuses.
  assert.equal(services.app.environment.POSTGRES_PASSWORD_FILE, undefined);
  for (const service of ['postgres', 'app', 'caddy', 'init'])
    for (const name of names) assert.equal(services[service].environment?.[name], undefined, `${service} gets ${name} only as a file`);
  // Only the two fill-in values: with either missing, Compose refuses and names the line to fill in.
  for (const missing of ['GYM_HOSTNAME', 'ACME_EMAIL'])
    assert.throws(() => render([nasFile], without(values, missing)), new RegExp(`${missing} is missing a value: Fill in your`));
  assert.ok(render([nasFile], { APP_IMAGE: values.APP_IMAGE, GYM_HOSTNAME: 'gym.example.test', ACME_EMAIL: 'owner@example.test' }));
});

test('the asset list is one list of named assets built from deploy/', () => {
  const list = readNasList(read(nasListPath).toString('utf8'));
  assert.deepEqual(list, [
    { name: 'compose.yaml', kind: 'compose', source: 'compose.nas.yaml' },
    { name: 'compose-files.zip', kind: 'zip', source: 'compose.nas.yaml' },
  ]);
  for (const asset of list) assert.ok(read(asset.source), `deploy/${asset.source} exists`);
  assert.throws(() => readNasList('# only a comment\n  # and an indented one\n'), /lists no assets/);
  assert.throws(() => readNasList('setup.sh script setup.sh\n'), /Invalid release\/nas-assets\.txt line/);
  assert.throws(() => buildNasAssets({ read: (path) => (path === nasListPath ? undefined : read(path)), pins: {}, time: 1_765_000_000 }),
    /deploy\/release\/nas-assets\.txt is missing/);
});

test('the compose asset pins every image by digest and writes the config files inline, byte for byte', { skip: noCompose }, () => {
  const assets = buildNasAssets({ read, pins: { APP_IMAGE: appImage }, time: 1_765_000_000 });
  const text = assets.get('compose.yaml').toString('utf8');
  const images = [...text.matchAll(/^\s+image:\s*(\S+)\s*$/gm)].map(([, image]) => image);
  assert.equal(images.length, 4);
  for (const image of images) assert.match(image, /@sha256:[a-f0-9]{64}$/);
  assert.doesNotMatch(text, /\$\{APP_IMAGE/);
  assert.deepEqual(configFiles(text, 'the asset'), []);
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-asset-'));
  try {
    // Rendered on its own, in an empty folder: nothing beside it, APP_IMAGE unset.
    writeFileSync(join(temporary, 'compose.yaml'), assets.get('compose.yaml'));
    const asset = render([join(temporary, 'compose.yaml')], without(values, 'APP_IMAGE'));
    // Compose's own output writes a `$` as `$$` again; the config files hold no `$$` of their own.
    for (const [name, path] of [['caddyfile', 'Caddyfile'], ['roles', 'postgres/01-roles.sh']]) {
      assert.ok(!read(path).toString('utf8').includes('$$'));
      assert.equal(asset.configs[name].content.replaceAll('$$', '$'), read(path).toString('utf8'), `${path} inline`);
      assert.equal(asset.configs[name].file, undefined);
    }
    const source = render([nasFile], { ...values, APP_IMAGE: appImage });
    assert.equal(asset.services.app.image, appImage);
    assert.equal(asset.services.init.image, appImage);
    // Apart from the configs' form, the asset is the source.
    assert.ok(same(asset.services, source.services));
    assert.ok(same(asset.volumes, source.volumes) && same(asset.networks, source.networks));
    assert.equal(asset.services.postgres.image, render([installerFile]).services.postgres.image);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('the zip holds the pinned source beside its config files, and is the same every time', () => {
  const build = () => buildNasAssets({ read, pins: { APP_IMAGE: appImage }, time: 1_765_000_000 });
  const first = build(), second = build();
  assert.ok(first.get('compose-files.zip').equals(second.get('compose-files.zip')));
  assert.ok(first.get('compose.yaml').equals(second.get('compose.yaml')));
  const entries = readZip(first.get('compose-files.zip'));
  assert.deepEqual([...entries.keys()], ['compose.yaml', 'Caddyfile', 'postgres/', 'postgres/01-roles.sh']);
  assert.equal(entries.get('compose.yaml').data.toString('utf8'), pinImages(read('compose.nas.yaml').toString('utf8'), { APP_IMAGE: appImage }, 'source'));
  assert.ok(entries.get('Caddyfile').data.equals(read('Caddyfile')));
  assert.ok(entries.get('postgres/01-roles.sh').data.equals(read('postgres/01-roles.sh')));
  assert.equal(entries.get('compose.yaml').mode, 0o100644);
  assert.equal(entries.get('postgres/').mode, 0o40755);
  // Another time gives other bytes; the manifest lines name each asset with its SHA-256, in list order.
  assert.ok(!buildNasAssets({ read, pins: { APP_IMAGE: appImage }, time: 1_765_000_002 }).get('compose-files.zip').equals(first.get('compose-files.zip')));
  const lines = nasManifestLines(first);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^nas\.compose\.yaml=sha256:[a-f0-9]{64}$/);
  assert.match(lines[1], /^nas\.compose-files\.zip=sha256:[a-f0-9]{64}$/);
});

test('an image without a digest, an unused pin or an unusable config file builds nothing', () => {
  const source = read('compose.nas.yaml').toString('utf8');
  const build = (text, pins = { APP_IMAGE: appImage }, files = {}) => buildNasAssets({
    read: (path) => (path === 'compose.nas.yaml' ? Buffer.from(text) : files[path] ?? read(path)), pins, time: 1_765_000_000 });
  assert.throws(() => build(source, {}), /\$\{APP_IMAGE:\?set an explicit version or digest\}, which is not pinned by digest/);
  assert.throws(() => build(source, { APP_IMAGE: 'registry.example/plaingym/app:v1.2.3' }), /Invalid pin/);
  assert.throws(() => build(source, { APP_IMAGE: appImage, UPDATER_IMAGE: appImage }), /no image \$\{UPDATER_IMAGE\} to pin/);
  assert.throws(() => build(source.replace('    image: caddy:2.11.9-alpine@', '    image: caddy:2.11.9-alpine\n    x-was: ')), /caddy:2\.11\.9-alpine, which is not pinned/);
  assert.throws(() => build(source.replace('file: ./Caddyfile', 'file: ./Missing')), /names the config file Missing, which deploy\/ lacks/);
  assert.throws(() => build(source.replace('file: ./Caddyfile', 'file: ../Caddyfile')), /is not a \.\/ path inside deploy/);
  assert.throws(() => build(source, undefined, { Caddyfile: Buffer.from('a\r\nb\n') }), /LF line ends/);
  assert.throws(() => build(source, undefined, { Caddyfile: Buffer.from('a\n\n') }), /exactly one line end/);
  assert.throws(() => build(source, undefined, { Caddyfile: Buffer.from('  a\n') }), /must not start with white space/);
  // A file asset is its source as it is: a new line in the list is all a new asset needs.
  const extended = `${read(nasListPath).toString('utf8')}setup.sh file postgres/01-roles.sh\n`;
  const listed = buildNasAssets({ read: (path) => (path === nasListPath ? Buffer.from(extended) : read(path)), pins: { APP_IMAGE: appImage }, time: 1_765_000_000 });
  assert.deepEqual([...listed.keys()], ['compose.yaml', 'compose-files.zip', 'setup.sh']);
  assert.ok(listed.get('setup.sh').equals(read('postgres/01-roles.sh')));
  assert.match(nasManifestLines(listed)[2], /^nas\.setup\.sh=sha256:[a-f0-9]{64}$/);
  assert.throws(() => writeZip([{ name: '../x', data: Buffer.from('x') }], 1_765_000_000), /Invalid zip entry name/);
});

test('the command builds the committed source, the same bytes as the module, and prints the manifest lines', () => {
  const revision = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const committed = spawnSync('git', ['-C', repository, 'cat-file', '-e', `${revision}:deploy/compose.nas.yaml`]);
  if (committed.status !== 0) return;
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-command-'));
  try {
    const out = join(temporary, 'out');
    const printed = execFileSync(process.execPath, [join(deploy, 'release/nas-assets.mjs'), '--revision', revision, '--pin', `APP_IMAGE=${appImage}`, '--out', out],
      { encoding: 'utf8' });
    const time = Number(execFileSync('git', ['-C', repository, 'show', '-s', '--format=%ct', revision], { encoding: 'utf8' }).trim());
    const fromGit = (path) => { try { return execFileSync('git', ['-C', repository, 'show', `${revision}:deploy/${path}`]); } catch { return undefined; } };
    const expected = buildNasAssets({ read: fromGit, pins: { APP_IMAGE: appImage }, time });
    assert.equal(printed, `${nasManifestLines(expected).join('\n')}\n`);
    for (const [name, bytes] of expected) assert.ok(readFileSync(join(out, name)).equals(bytes), name);
    const refused = spawnSync(process.execPath, [join(deploy, 'release/nas-assets.mjs'), '--revision', revision, '--out', join(temporary, 'none')], { encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /which is not pinned by digest/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
