// SPDX-License-Identifier: AGPL-3.0-only
// The image with only <NAME>_FILE set (deploy/README.md, "Secret files"): `gym-app init` makes the files and keeps them
// when run again, PostgreSQL creates the roles from them, the app migrates and starts, the commands that skip the
// entrypoint read the same files, and a variable that differs from its file refuses the start without its value.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const image = process.argv[2];
assert.ok(image, 'Usage: node deploy/test/secret-files.mjs IMAGE');
const postgresImage = /^\s+image: (postgres:\S+)$/m.exec(readFileSync(join(root, 'compose.yaml'), 'utf8'))?.[1];
assert.ok(postgresImage, 'compose.yaml pins the PostgreSQL image');
const temporary = mkdtempSync(join(tmpdir(), 'plaingym-secret-files-'));
const project = 'plaingym-secret-files-' + randomUUID();
const directory = '/run/secrets/plaingym';
const files = {
  POSTGRES_PASSWORD_FILE: `${directory}/postgres_password`, APP_PASSWORD_FILE: `${directory}/app_password`,
  MAINTENANCE_PASSWORD_FILE: `${directory}/maintenance_password`, APP_ENCRYPTION_KEY_FILE: `${directory}/app_encryption_key`,
  AUTH_SECRET_FILE: `${directory}/auth_secret`, SETUP_TOKEN_FILE: `${directory}/setup_token`,
};
const { POSTGRES_PASSWORD_FILE, ...appFiles } = files;
// JSON is YAML, so Compose reads this file as it is.
const definition = {
  name: project,
  services: {
    init: {
      image, profiles: ['init'], user: '0', network_mode: 'none', command: ['gym-app', 'init'],
      environment: { ...files, GYM_HOSTNAME: 'gym.localhost' }, volumes: [`secrets:${directory}`],
    },
    postgres: {
      image: postgresImage,
      environment: { POSTGRES_DB: 'plaingym', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD_FILE, APP_PASSWORD_FILE: files.APP_PASSWORD_FILE,
        MAINTENANCE_PASSWORD_FILE: files.MAINTENANCE_PASSWORD_FILE },
      volumes: ['pgdata:/var/lib/postgresql', `secrets:${directory}:ro`,
        `${join(root, 'postgres/01-roles.sh')}:/docker-entrypoint-initdb.d/01-roles.sh:ro`],
      healthcheck: { test: ['CMD-SHELL', 'pg_isready -h 127.0.0.1 -U postgres -d plaingym'], interval: '2s', timeout: '3s', retries: 60 },
      networks: ['database'],
    },
    app: {
      image, read_only: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'],
      tmpfs: ['/tmp:size=32m,mode=1777,noexec,nosuid'],
      environment: { ...appFiles, TENANCY: 'single', GYM_HOSTNAME: 'gym.localhost',
        UPLOADS_DIR: '/var/lib/plaingym/uploads', BACKUP_STAGING_DIR: '/var/lib/plaingym/staging' },
      volumes: ['appdata:/var/lib/plaingym', `secrets:${directory}:ro`],
      depends_on: { postgres: { condition: 'service_healthy' } },
      networks: ['database'],
    },
  },
  networks: { database: { internal: true } },
  volumes: { secrets: {}, pgdata: {}, appdata: {} },
};
writeFileSync(join(temporary, 'compose.json'), JSON.stringify(definition, null, 2));
const prefix = ['compose', '--project-directory', temporary, '-f', join(temporary, 'compose.json'), '-p', project, '--profile', 'init'];
const options = { encoding: 'utf8', timeout: 240_000, killSignal: 'SIGKILL', windowsHide: true };
const compose = (args) => execFileSync('docker', [...prefix, ...args], { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
/** A command expected to fail: its status and stderr. */
const attempt = (args) => {
  const result = spawnSync('docker', [...prefix, ...args], options);
  assert.ifError(result.error);
  return result;
};
/** Each file's owner, mode and digest, read as root in the init's container. */
const inspect = () => compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', 'init', '-c',
  `cd ${directory} && for file in *; do printf "%s %s %s\\n" "$file" "$(stat -c "%u:%g %a" "$file")" "$(sha256sum < "$file" | cut -c1-64)"; done`]);
const link = /^Setup link: https:\/\/gym\.localhost\/setup#token=[0-9a-f]{64}$/;
const other = randomBytes(32).toString('hex');

try {
  const first = compose(['run', '--rm', '-T', 'init']).trim().split('\n');
  assert.deepEqual(first.slice(0, -1), Object.entries(files).map(([name, path]) => `generated ${name} ${path}`));
  assert.match(first.at(-1), link);
  const made = inspect();
  assert.deepEqual(made.trim().split('\n').map(line => line.split(' ').slice(0, 3).join(' ')), [
    'app_encryption_key 1000:1000 600', 'app_password 1000:999 640', 'auth_secret 1000:1000 600',
    'maintenance_password 1000:999 640', 'postgres_password 999:999 600', 'setup_token 1000:1000 600',
  ]);

  const again = compose(['run', '--rm', '-T', 'init']).trim().split('\n');
  assert.deepEqual(again.slice(0, -1), Object.entries(files).map(([name, path]) => `kept ${name} ${path}`));
  assert.equal(again.at(-1), first.at(-1));
  const conflict = attempt(['run', '--rm', '-T', '-e', `AUTH_SECRET=${other}`, 'init']);
  assert.equal(conflict.status, 3, conflict.stderr);
  assert.match(conflict.stderr, /AUTH_SECRET is set and differs from the file AUTH_SECRET_FILE names/);
  assert.doesNotMatch(conflict.stderr + conflict.stdout, new RegExp(other));
  assert.equal(inspect(), made, 'the init never changes a file');

  // Only *_FILE set: roles from the files on PostgreSQL's first start, then the entrypoint's role check and migrations.
  compose(['up', '-d', '--wait', '--wait-timeout', '180', 'postgres', 'app']);
  assert.ok(Number(compose(['exec', '-T', 'postgres', 'psql', '-X', '-U', 'postgres', '-d', 'plaingym', '-qtAc',
    'select count(*) from drizzle.__drizzle_migrations']).trim()) > 0, 'the app migrated');
  assert.equal(compose(['exec', '-T', 'app', 'gym-app', 'setup-link']).trim(), first.at(-1).slice('Setup link: '.length));
  compose(['exec', '-T', 'app', '/app/deploy/database.sh', 'roles']);
  assert.match(compose(['exec', '-T', 'app', 'node', '/app/maintenance.mjs', 'restore-connect']), /The app role can connect again/);
  assert.match(compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'app', '/app/maintenance.mjs', 'restore-connect']),
    /The app role can connect again/);

  for (const [what, args] of [
    ['the entrypoint', ['run', '--rm', '--no-deps', '-T', '-e', `APP_ENCRYPTION_KEY=${other}`, 'app']],
    ['gym-app', ['exec', '-T', '-e', `APP_ENCRYPTION_KEY=${other}`, 'app', 'gym-app', 'setup-link']],
    ['the maintenance entry', ['exec', '-T', '-e', `APP_ENCRYPTION_KEY=${other}`, 'app', 'node', '/app/maintenance.mjs', 'restore-connect']],
  ]) {
    const refused = attempt(args);
    assert.notEqual(refused.status, 0, `${what} must refuse a key that differs from its file`);
    assert.match(refused.stderr, /APP_ENCRYPTION_KEY is set and differs from the file APP_ENCRYPTION_KEY_FILE names; remove one of the two\. Refusing to start/, what);
    assert.doesNotMatch(refused.stderr + refused.stdout, new RegExp(other), what);
  }
  console.log('PASS: init generates, keeps and refuses; roles, migrations and the app start from files alone; gym-app, database.sh and maintenance.mjs read them; a differing variable refuses.');
} catch (error) {
  for (const service of ['postgres', 'app']) {
    try { console.error(compose(['logs', '--no-color', '--tail', '40', service])); }
    catch { /* Keep the original failure if the logs are unavailable. */ }
  }
  throw error;
} finally {
  try { compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']); }
  catch (error) { console.warn(`::warning::Could not remove the secret files stack ${project}: ${error.message}`); }
  rmSync(temporary, { recursive: true, force: true });
}
