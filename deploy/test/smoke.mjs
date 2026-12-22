// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstUp } from './host-ports.mjs';
import { expectedSourceLocation } from './source-link.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const image = process.argv[2];
assert.ok(image, 'Usage: node deploy/test/smoke.mjs IMAGE');
const temporary = mkdtempSync(join(tmpdir(), 'plaingym-image-'));
const project = 'plaingym-image-' + randomUUID();
const envFile = join(temporary, '.env');
const env = {
  ...process.env,
  COMPOSE_PROJECT_NAME: project, APP_IMAGE: image,
  GYM_HOSTNAME: 'gym.localhost', ACME_EMAIL: 'test@example.org',
  HTTP_PORT: '127.0.0.1:0', HTTPS_PORT: '127.0.0.1:0',
  POSTGRES_DB: 'plaingym', POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
  APP_PASSWORD: randomBytes(24).toString('hex'), MAINTENANCE_PASSWORD: randomBytes(24).toString('hex'),
  APP_ENCRYPTION_KEY: randomBytes(32).toString('hex'), AUTH_SECRET: randomBytes(32).toString('hex'), SETUP_TOKEN: randomBytes(32).toString('hex'),
};
writeFileSync(envFile, '', { mode: 0o600 });
const docker = (args, options = {}) => execFileSync('docker', args, {
  env, encoding: 'utf8', timeout: 180_000, killSignal: 'SIGKILL', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...options,
});
const prefix = ['compose', '--project-directory', root, '--env-file', envFile, '-p', project, '-f', join(root, 'compose.yaml')];
const compose = (args, options) => docker([...prefix, ...args], options);
const sql = (query) => compose(['exec', '-T', 'postgres', 'psql', '-X', '-U', 'postgres', '-d', 'plaingym', '-v', 'ON_ERROR_STOP=1', '-qtAc', query]);
const get = (protocol, port, ca, path = '/healthz', accept = 'application/json', payload, extra = {}) => new Promise((resolveRequest, reject) => {
  const request = protocol.request({
    hostname: '127.0.0.1', port, path, servername: 'gym.localhost',
    method: payload ? 'POST' : 'GET',
    headers: { host: 'gym.localhost', accept, ...(payload ? { 'content-type': 'application/json', origin: 'https://gym.localhost' } : {}), ...extra }, ca, timeout: 5000,
  }, (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => resolveRequest({ status: response.statusCode, headers: response.headers, body }));
  });
  request.on('timeout', () => request.destroy(new Error('HTTPS timeout')));
  request.on('error', reject);
  request.end(payload ? JSON.stringify(payload) : undefined);
});
try {
  for (const file of ['Caddyfile', 'demo/Caddyfile']) {
    const content = readFileSync(join(root, file), 'utf8');
    assert.equal(compose(['run', '--rm', '--no-deps', '-T', 'caddy', 'caddy', 'fmt', '-'], { input: content }), content,
      `${file} must stay formatted with caddy fmt`);
  }
  // Every Caddy log in deploy/ cuts a request alike: Caddy's own log in each configuration, and the access log here.
  // The demo configurations aren't run below, so their cuts are compared as text.
  const requestCuts = (file) => readFileSync(join(root, file), 'utf8').split('\n').map((line) => line.trim())
    .filter((line) => line.startsWith('request>'));
  const cuts = requestCuts('demo/Caddyfile');
  assert.equal(cuts.length, 3, 'the demo log cuts the address, the Referer query and the setup token header');
  assert.deepEqual(requestCuts('demo/Caddyfile.local.conf'), cuts, 'the local demo log cuts requests alike');
  // The origin secret header exists only in this Caddyfile, and both of its logs drop it.
  const originCut = 'request>headers>X-Origin-Secret delete';
  assert.deepEqual(requestCuts('Caddyfile').filter((line) => line !== originCut), [...cuts, ...cuts],
    'the error log and the access log cut requests alike');
  assert.equal(requestCuts('Caddyfile').filter((line) => line === originCut).length, 2, 'both logs drop the origin secret header');
  assert.equal(docker(['run', '--rm', '--network', 'none', '--entrypoint', 'cat', image, '/app/cloudflare-ranges.txt']),
    readFileSync(join(root, 'cloudflare-ranges.txt'), 'utf8'), 'the app image packages the canonical proxy list');
  // The ports are the system's to pick, so this stack's first start only logs what holds the host's ports if it fails.
  const up = ['up', '-d', '--wait', '--wait-timeout', '120'];
  if (process.env.SMOKE_MIGRATE_IMAGE) {
    await firstUp(() => compose(up, { env: { ...env, APP_IMAGE: process.env.SMOKE_MIGRATE_IMAGE } }));
    compose(['stop', 'app']);
    compose(up);
  } else await firstUp(() => compose(up));
  const appId = compose(['ps', '-q', 'app']).trim();
  const configuration = JSON.parse(docker(['inspect', appId]))[0];
  assert.equal(configuration.Config.User, 'node');
  assert.equal(configuration.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(configuration.HostConfig.CapDrop, ['ALL']);
  assert.ok(configuration.HostConfig.SecurityOpt.includes('no-new-privileges:true'));
  assert.equal(configuration.HostConfig.Memory, 512 * 1024 * 1024);
  assert.ok(!configuration.Mounts.some((mount) => /docker[.]sock/.test(mount.Destination)));
  assert.ok(configuration.Mounts.some((mount) => mount.Type === 'volume' && mount.Destination === '/var/lib/plaingym'));
  const pgClientVersion = /^postgresql-client-18=(\d+\.\d+)-/m.exec(readFileSync(join(root, 'apt-runtime-pins.txt'), 'utf8'))?.[1];
  assert.ok(pgClientVersion, 'the runtime pins must declare a PostgreSQL client version');
  compose(['exec', '-T', 'app', 'sh', '-ec', [
    'test "$(id -u)" -ne 0',
    'test -s /app/assets/fonts/NotoSans-Regular.ttf',
    'test -s /app/public/index.html',
    'test -s /app/packs/bjj.json',
    'test -s /app/packs/judo.json',
    'test -s /app/packs/karate.json',
    'test -s /app/packs/muay-thai.json',
    'test -s /app/packs/functional-fitness.json',
    'test -s /app/packs/taekwondo.json',
    'test -s /app/THIRD_PARTY_LICENSES',
    'test "$(command -v gym-app)" = /usr/local/bin/gym-app',
    'test -z "$(command -v docker)"',
    'touch /var/lib/plaingym/staging/test && rm /var/lib/plaingym/staging/test',
    `pg_dump --version | grep -F "PostgreSQL) ${pgClientVersion} "`,
    `pg_restore --version | grep -F "PostgreSQL) ${pgClientVersion} "`,
  ].join('\n')]);
  assert.throws(() => compose(['exec', '-T', 'app', 'touch', '/app/should-fail']));
  compose(['exec', '-T', 'app', '/app/deploy/database.sh', 'migrate']);
  // The image's own pg_dump and pg_restore (and the libpq they load) dump this database and restore it as the app's
  // backups do: the same arguments, restore options and connection variables, with the restore reading standard input.
  // The dump recreates the public schema, so the scratch database starts without one.
  // The previous-release compatibility run also runs older copies of this script against newer deployment files, so
  // those files must keep what an older copy uses here: a database service named postgres, the app service's
  // MAINTENANCE_PASSWORD (and its MAINTENANCE_DATABASE_URL, for a copy that dumps by URL), and its writable
  // /var/lib/plaingym/staging.
  sql('CREATE DATABASE smoke_restore OWNER maintenance');
  compose(['exec', '-T', 'postgres', 'psql', '-X', '-U', 'postgres', '-d', 'smoke_restore', '-v', 'ON_ERROR_STOP=1',
    '-qc', 'DROP SCHEMA public']);
  // Copies of restoreOverrides, of the pg_dump and pg_restore arguments (apart from the database) and of the fixed
  // connection variables tool() sets (in `connection` below), all in
  // apps/server/src/areas/health/backups.database.ts, which this script can't import;
  // packages/db/src/catalog.test.ts fails when they differ.
  const restoreOverrides = { default_transaction_read_only: 'off', statement_timeout: '0', lock_timeout: '0',
    idle_in_transaction_session_timeout: '0', transaction_timeout: '0' };
  const dumpArguments = ['--format=custom', '--compress=gzip:6', '--no-owner', '--schema=public', '--schema=drizzle'];
  const restoreArguments = ['--single-transaction', '--exit-on-error', '--no-owner'];
  const restoreOptions = Object.entries(restoreOverrides).map(([name, value]) => `-c ${name}=${value}`).join(' ');
  // The container's shell expands the password into each tool's environment, never into its arguments.
  const connection = 'PGHOST=postgres PGUSER=maintenance PGPASSWORD="$MAINTENANCE_PASSWORD" PGCONNECT_TIMEOUT=10';
  const dumpCommand = `${connection} PGDATABASE=${env.POSTGRES_DB} pg_dump ${dumpArguments.join(' ')} --file="$dump"`;
  // A pipe, as the app feeds pg_restore: it can't seek in the dump.
  const restore = `cat "$dump" | ${connection} PGOPTIONS='${restoreOptions}' `
    + `pg_restore --dbname=smoke_restore ${restoreArguments.join(' ')}`;
  compose(['exec', '-T', 'app', 'sh', '-ec', [
    'dump=/var/lib/plaingym/staging/smoke.dump',
    dumpCommand,
    'pg_restore --list "$dump" | grep -F " TABLE DATA public gyms "',
    restore,
    'rm "$dump"',
  ].join('\n')]);
  console.log(`Restored the dump with: ${restore}`);
  const restoredValue = (database, query) => compose(['exec', '-T', 'postgres', 'psql', '-X', '-U', 'postgres', '-d', database,
    '-v', 'ON_ERROR_STOP=1', '-qtAc', query]).trim();
  const gyms = 'select count(*) from public.gyms';
  assert.equal(restoredValue('smoke_restore', gyms), restoredValue('plaingym', gyms), 'the restored database keeps every gym');
  // The install has no gym yet, so the applied migrations are the rows the restore must carry.
  const migrations = "select count(*) || ':' || md5(string_agg(hash || ':' || created_at, ',' order by id)) from drizzle.__drizzle_migrations";
  const applied = restoredValue('plaingym', migrations);
  assert.match(applied, /^[1-9]\d*:[0-9a-f]{32}$/, 'the dumped database has applied migrations');
  assert.equal(restoredValue('smoke_restore', migrations), applied, 'the restored database keeps every applied migration');
  sql('DROP DATABASE smoke_restore');
  const tableCount = Number(sql("SELECT count(*) FROM pg_tables WHERE schemaname = 'public'").trim());
  const expectedTables = 116;
  // Newer migrations may add tables while the previous image still runs on that schema.
  if (process.env.SMOKE_MIGRATE_IMAGE) assert.ok(tableCount >= expectedTables, `Expected at least ${expectedTables} public tables, got ${tableCount}`);
  else assert.equal(tableCount, expectedTables);
  assert.equal(sql("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)").trim(), '0');
  compose(['exec', '-T', 'app', 'node', '/app/maintenance.mjs', 'resume']);
  // Actual role drift must fail startup, even while Postgres is healthy.
  sql('ALTER ROLE app BYPASSRLS');
  assert.throws(() => compose(['run', '--rm', '--no-deps', '-T', 'app', 'true']));
  sql('ALTER ROLE app NOBYPASSRLS');
  sql('SET ROLE maintenance; CREATE TABLE deployment_probe(id integer);');
  assert.throws(() => compose(['exec', '-T', 'app', '/app/deploy/database.sh', 'migrate']));
  sql('DROP TABLE deployment_probe');
  compose(['exec', '-T', 'app', '/app/deploy/database.sh', 'roles']);

  const caddyId = compose(['ps', '-q', 'caddy']).trim();
  assert.equal(compose(['exec', '-T', 'caddy', 'cat', '/proc/sys/net/ipv4/tcp_wmem']).trim().replace(/\s+/g, ' '),
    '4096 16384 524288', 'the shipped TCP send-buffer policy applies in Caddy on this architecture');
  assert.equal(compose(['exec', '-T', 'caddy', 'cat', '/proc/sys/net/ipv4/tcp_rmem']).trim().replace(/\s+/g, ' '),
    '4096 131072 524288', 'the shipped TCP receive-buffer policy applies in Caddy on this architecture');
  const caPath = join(temporary, 'root.crt');
  docker(['cp', caddyId + ':/data/caddy/pki/authorities/local/root.crt', caPath]);
  const ca = readFileSync(caPath);
  const httpPort = Number(compose(['port', 'caddy', '80']).trim().split(':').at(-1));
  const httpsPort = Number(compose(['port', 'caddy', '443']).trim().split(':').at(-1));
  const redirect = await get(http, httpPort);
  assert.equal(redirect.status, 308);
  const response = await get(https, httpsPort, ca);
  assert.equal(response.status, 200);
  const health = JSON.parse(response.body);
  assert.equal(health.status, 'ok');
  // A release or a nightly prerelease (X.Y.0-nightly.N), either with a dry run's build metadata.
  assert.match(health.version, /^\d+\.\d+\.\d+(?:-nightly\.[1-9]\d*)?(?:\+[A-Za-z0-9.-]+)?$/);
  assert.match(health.commit, /^(?:[a-f0-9]{40}|unknown)$/);
  const catalog = await get(https, httpsPort, ca, '/api/content-packs/catalog');
  assert.equal(catalog.status, 200);
  const packs = JSON.parse(catalog.body).data;
  assert.deepEqual(packs.map((pack) => pack.id), ['bjj', 'functional-fitness', 'judo', 'karate', 'muay-thai', 'taekwondo']);
  for (const pack of packs) {
    assert.deepEqual(Object.keys(pack).sort(), ['id', 'name', 'summary', 'version']);
    assert.equal(pack.version, 1);
    assert.ok(pack.summary.length > 0);
  }
  const setup = await get(https, httpsPort, ca, '/setup', 'text/html');
  assert.equal(setup.status, 200);
  assert.match(setup.headers['content-type'], /text\/html/);
  assert.ok(setup.body.includes('/assets/'));
  assert.equal((await get(https, httpsPort, ca, '/api/setup')).status, 200);
  for (const path of ['/api/setup/start', '/api/setup/owner', '/api/setup/restore'])
    assert.equal((await get(https, httpsPort, ca, path, 'application/json', {})).status, 403);
  assert.equal(compose(['exec', '-T', 'app', 'gym-app', 'setup-link']).trim(), 'https://gym.localhost/setup#token=' + env.SETUP_TOKEN);
  const source = await get(https, httpsPort, ca, '/source');
  assert.equal(source.status, 302);
  const imageSourceUrl = configuration.Config.Env.find((entry) => entry.startsWith('IMAGE_SOURCE_URL='))?.slice('IMAGE_SOURCE_URL='.length);
  assert.ok(imageSourceUrl, 'the image keeps its source link as IMAGE_SOURCE_URL');
  if (process.env.SMOKE_IMAGE_SOURCE_URL) assert.equal(imageSourceUrl, process.env.SMOKE_IMAGE_SOURCE_URL);
  assert.equal(source.headers.location, expectedSourceLocation(process.env.SOURCE_URL, imageSourceUrl));
  assert.ok(configuration.Config.Env.includes('APP_VERSION=' + health.version));
  assert.ok(configuration.Config.Env.includes('APP_REVISION=' + health.commit));
  if (process.env.VERSION) assert.equal(health.version, process.env.VERSION);
  // gym-app dispatches CLI commands through the same bundle inside the container.
  const cli = spawnSync('docker', [...prefix, 'exec', '-T', 'app', 'gym-app', 'unknown-command'], { encoding: 'utf8', env, timeout: 30_000, killSignal: 'SIGKILL' });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /Unknown command/);
  // Signed-link routes require a gym; keep first-boot assertions above on the empty install.
  sql("INSERT INTO gyms (id, name, slug) VALUES ('" + randomUUID() + "', 'Image smoke gym', 'image-smoke')");
  const linkScript = await get(https, httpsPort, ca, '/l/client.js', 'text/javascript');
  assert.equal(linkScript.status, 200);
  assert.match(linkScript.headers['content-type'], /javascript/);
  assert.ok(linkScript.body.length > 0);
  // Reuse initialized volumes: the role bootstrap must not run a second time.
  compose(['restart', 'postgres', 'app']);
  compose(['up', '-d', '--wait', '--wait-timeout', '90']);
  compose(['exec', '-T', 'app', 'node', '/app/deploy/healthcheck.mjs']);
  // The worker re-claims a job whose lease expired and finishes it, fails one whose lease expired at its last attempt,
  // and finishes that one once it is reset for a retry.
  const retried = randomUUID(), exhausted = randomUUID(), jobKey = 'image-smoke-' + randomUUID();
  const stuckJob = (id, maxAttempts) => `('${id}', NULL, 'intake-rate-limits.sweep', '{"version":1,"timezone":"UTC","value":{}}'::jsonb,
    now(), 1, ${maxAttempts}, 'running', now() - interval '1 minute', '${randomUUID()}', '${jobKey}:${id}')`;
  sql(`INSERT INTO jobs (id, gym_id, name, payload, run_at, attempts, max_attempts, status, locked_until, lock_token, idempotency_key)
    VALUES ${stuckJob(retried, 3)}, ${stuckJob(exhausted, 1)}`);
  const jobState = (id) => sql(`SELECT status || ':' || coalesce(last_error, '') FROM jobs WHERE id = '${id}'`).trim();
  const waitForJobs = async (expected) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const states = [jobState(retried), jobState(exhausted)];
      if (states.every((state, index) => state === expected[index])) return;
      if (Date.now() > deadline) assert.fail(`Smoke jobs reached ${states.join(', ')}, expected ${expected.join(', ')}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
    }
  };
  await waitForJobs(['succeeded:', 'failed:Lease expired after final attempt']);
  sql(`UPDATE jobs SET status = 'pending', attempts = 0, run_at = now(), finished_at = NULL, locked_until = NULL,
    lock_token = NULL, last_error = NULL, acknowledged_at = NULL WHERE id = '${exhausted}'`);
  await waitForJobs(['succeeded:', 'succeeded:']);
  sql(`DELETE FROM jobs WHERE id IN ('${retried}', '${exhausted}')`);
  assert.equal(sql(`SELECT count(*) FROM jobs WHERE idempotency_key LIKE '${jobKey}:%'`).trim(), '0');
  // Caddy's access log is off unless turned on. Turned on, it keeps no link token (a signed, display or private lesson
  // cancel link's), round timer key, leaderboard photo reference, demo creation ticket, query string or setup token,
  // neither in the logged address nor in the Location of the redirect from plain HTTP.
  const caddyLines = () => {
    const logs = spawnSync('docker', [...prefix, 'logs', '--no-color', '--no-log-prefix', 'caddy'],
      { env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(logs.status, 0, logs.stderr);
    return `${logs.stdout}\n${logs.stderr}`.split('\n');
  };
  const jsonEntries = (lines) => lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  const accessEntries = () => jsonEntries(caddyLines()).filter((entry) => entry.logger?.startsWith('http.log.access'));
  const publishedPort = (inside) => Number(compose(['port', 'caddy', inside]).trim().split(':').at(-1));
  const publishedPorts = () => ({ http: publishedPort('80'), https: publishedPort('443') });
  const pause = () => new Promise((resolveWait) => setTimeout(resolveWait, 1000));
  const secret = (bytes) => randomBytes(bytes).toString('base64url');
  // While the app doesn't answer, as during a restart, Caddy answers 502 itself and logs the failed request in an error
  // line, which the site's access log block doesn't cover. With the access log off or on, no line Caddy logs keeps a
  // link token, round timer key, leaderboard photo reference, demo creation ticket, query string, cookie,
  // authorization or setup token, and the error line still says what failed.
  const checkUnanswered = async (ports, accessLogOn) => {
    const state = accessLogOn ? 'on' : 'off';
    compose(['stop', 'app']);
    const unanswered = Object.fromEntries(['timerKey', 'linkToken', 'photoReference', 'cancelToken', 'demoTicket',
      'query', 'setupToken', 'cookie', 'authorization'].map((name) => [name, secret(32)]));
    const failing = [
      [`/timer/${unanswered.timerKey}/state?v=${unanswered.query}`, '/timer//state'],
      [`/display/${unanswered.linkToken}?v=${unanswered.query}`, '/display/'],
      [`/display/${unanswered.linkToken}/timers/${unanswered.timerKey}/run?v=${unanswered.query}`, '/display//timers//run', {}],
      [`/display/${unanswered.linkToken}/leaderboard/photos/${unanswered.photoReference}`, '/display//leaderboard/photos/'],
      [`/l/${unanswered.linkToken}?v=${unanswered.query}`, '/l/'],
      [`/privates/cancel/${unanswered.cancelToken}?v=${unanswered.query}`, '/privates/cancel/'],
      [`/privates/cancel/${unanswered.cancelToken}`, '/privates/cancel/', {}],
      [`/api/demo/creations/${unanswered.demoTicket}`, '/api/demo/creations/'],
      [`/%74imer/${unanswered.timerKey}/state?v=${unanswered.query}`, '/'],
      [`/privates/%63ancel/${unanswered.cancelToken}`, '/'],
      [`/a/../timer/${unanswered.timerKey}?v=${unanswered.query}`, '/'],
      [`/privates/return?v=${unanswered.query}`, '/privates/return'],
      [`/healthz?v=${unanswered.query}`, '/healthz'],
    ];
    const refused = [];
    for (const [path, kept, payload] of failing) {
      for (const [scheme, protocol] of [['https', https], ['http', http]]) {
        const agent = `app-down-${state}-${refused.length}`;
        const { status } = await get(protocol, ports[scheme], ca, path, 'application/json', payload, {
          'user-agent': agent, 'x-setup-token': unanswered.setupToken, cookie: 'session=' + unanswered.cookie,
          referer: `https://gym.localhost/portal?v=${unanswered.query}`,
          authorization: 'Bearer ' + unanswered.authorization,
        });
        // Plain HTTP is redirected by Caddy itself, so only HTTPS reaches for the app.
        assert.equal(status, scheme === 'https' ? 502 : 308, `the ${scheme} answer with the app stopped for ${kept}`);
        refused.push({ agent, scheme, kept });
      }
    }
    const errorsBy = Date.now() + 30_000;
    const agentOf = (entry) => entry.request?.headers?.['User-Agent']?.[0];
    const isError = (entry) => entry.logger?.startsWith('http.log.error');
    let lines, logged;
    for (;;) {
      lines = caddyLines();
      logged = jsonEntries(lines);
      // The redirect from plain HTTP is no error: only the access log, when it is on, records it.
      if (refused.every(({ agent, scheme }) => (scheme === 'http' && !accessLogOn)
        || logged.some((entry) => agentOf(entry) === agent && (scheme === 'http' || isError(entry))))) break;
      assert.ok(Date.now() < errorsBy, `every request the access log (${state}) or an error covers must reach the Caddy log`);
      await pause();
    }
    const leaks = lines.flatMap((line) => Object.entries(unanswered).filter(([, value]) => line.includes(value))
      .map(([name]) => `${name} in ${line}`));
    assert.equal(leaks.length, 0,
      `with the access log ${state}, no Caddy log line may hold what these requests carried:\n${leaks.join('\n')}`);
    for (const { agent, kept } of refused.filter(({ scheme }) => scheme === 'https')) {
      const entry = logged.find((candidate) => agentOf(candidate) === agent && isError(candidate));
      assert.equal(entry.level, 'error');
      assert.equal(entry.status, 502);
      assert.match(entry.msg, /dial tcp/, 'the error line says the app could not be reached');
      assert.equal(entry.request.uri, kept, `the address the error line keeps for ${kept}`);
    }
    compose(['up', '-d', '--wait', '--wait-timeout', '90', '--no-deps', 'app']);
    assert.equal((await get(https, ports.https, ca)).status, 200, 'the app answers through Caddy again');
  };
  assert.deepEqual(accessEntries(), [], 'the access log is off by default');
  await checkUnanswered(publishedPorts(), false);
  assert.deepEqual(accessEntries(), [], 'failed requests stay out of the access log while it is off');
  compose(['up', '-d', '--wait', '--wait-timeout', '90', '--no-deps', 'caddy'], { env: { ...env, CADDY_ACCESS_LOG: 'stderr' } });
  const loggedPorts = publishedPorts();
  const servingBy = Date.now() + 60_000;
  while ((await get(https, loggedPorts.https, ca).catch(() => undefined))?.status !== 200) {
    assert.ok(Date.now() < servingBy, 'Caddy must serve again with its access log on');
    await pause();
  }
  const secrets = { timerKey: secret(16), linkToken: secret(32), photoReference: secret(32), cancelToken: secret(48),
    demoTicket: secret(32), query: secret(16), setupToken: secret(32) };
  const { timerKey, linkToken, photoReference, cancelToken, demoTicket, query } = secrets;
  // The requested address, the address the log keeps and, for a POST, its body.
  const addresses = [
    [`/timer/${timerKey}`, '/timer/'],
    [`/timer/${timerKey}?v=${query}`, '/timer/'],
    [`/timer/${timerKey}/state`, '/timer//state'],
    [`/timer/${timerKey}/state?v=${query}`, '/timer//state'],
    [`/display/${linkToken}/timers/${timerKey}?v=${query}`, '/display//timers/'],
    [`/display/${linkToken}/timers/${timerKey}/run`, '/display//timers//run', {}],
    [`/l/${linkToken}?v=${query}`, '/l/'],
    [`/display/${linkToken}`, '/display/'],
    [`/display/${linkToken}/leaderboard?v=${query}`, '/display//leaderboard'],
    [`/display/${linkToken}/leaderboard/photos/${photoReference}`, '/display//leaderboard/photos/'],
    [`/display/${linkToken}/leaderboard/photos/${photoReference}?v=${query}`, '/display//leaderboard/photos/'],
    [`/privates/cancel/${cancelToken}`, '/privates/cancel/'],
    [`/privates/cancel/${cancelToken}?v=${query}`, '/privates/cancel/', {}],
    [`/api/demo/creations/${demoTicket}`, '/api/demo/creations/'],
    [`/privates/return?v=${query}`, '/privates/return'],
    [`/healthz?v=${query}`, '/healthz'],
    ['/public/timers/screen.js', '/public/timers/screen.js'],
  ];
  const sent = [];
  for (const [path, kept, payload] of addresses) {
    for (const [scheme, protocol] of [['https', https], ['http', http]]) {
      // The user agent, which the log keeps, tells the entries apart. The Referer carries a query string to be cut.
      const agent = 'access-log-' + sent.length;
      const { status } = await get(protocol, loggedPorts[scheme], ca, path, 'application/json', payload,
        { 'user-agent': agent, 'x-setup-token': secrets.setupToken, referer: `https://gym.localhost/portal?v=${query}` });
      sent.push({ agent, scheme, kept, status });
    }
  }
  // Absolute-form request lines (also with an upper-case or other scheme, or no host), percent-encoded and dot segments,
  // over HTTPS only (the redirect's address is Caddy's).
  const host = 'https://gym.localhost';
  for (const [path, kept] of [
    [`${host}/timer/${timerKey}/state?v=${query}`, `${host}/timer//state`],
    [`${host}/l/${linkToken}?v=${query}`, `${host}/l/`],
    [`${host}/display/${linkToken}/timers/${timerKey}/run`, `${host}/display//timers//run`],
    [`${host}/privates/cancel/${cancelToken}`, `${host}/privates/cancel/`],
    [`/%74imer/${timerKey}/state?v=${query}`, '/'],
    [`/%6C/${linkToken}?v=${query}`, '/'],
    [`/l%2F${linkToken}`, '/'],
    [`/privates/%63ancel/${cancelToken}`, '/'],
    [`/display/${linkToken}/%74imers/${timerKey}/run`, '/'],
    [`/a/../timer/${timerKey}`, '/'],
    [`/l/./${linkToken}`, '/'],
    [`/l/%2e/${linkToken}`, '/'],
    [`HTTPS://gym.localhost/timer/${timerKey}`, `HTTPS://gym.localhost/timer/`],
    [`https:/timer/${timerKey}`, 'https:/timer/'],
    [`ws://gym.localhost/timer/${timerKey}`, 'ws://gym.localhost/timer/'],
    [`${host}/a/../timer/${timerKey}`, `${host}/`],
  ]) {
    const agent = 'access-log-' + sent.length;
    const { status } = await get(https, loggedPorts.https, ca, path, 'application/json', undefined,
      { 'user-agent': agent, referer: `https://gym.localhost/portal?v=${query}` });
    sent.push({ agent, scheme: 'https', kept, status });
  }
  const loggedBy = Date.now() + 30_000;
  let entries;
  for (;;) {
    entries = new Map(accessEntries().map((entry) => [entry.request.headers['User-Agent']?.[0], entry]));
    if (sent.every(({ agent }) => entries.has(agent))) break;
    assert.ok(Date.now() < loggedBy, 'every request must reach the access log');
    await pause();
  }
  for (const { agent, scheme, kept, status } of sent) {
    const entry = entries.get(agent);
    assert.equal(entry.request.uri, kept, `the ${scheme} address kept for ${kept}`);
    if (scheme === 'http') {
      assert.equal(status, 308);
      assert.deepEqual(entry.resp_headers.Location, ['https://gym.localhost' + kept], `the redirect kept for ${kept}`);
    }
  }
  const accessLog = JSON.stringify([...entries.values()]);
  for (const [name, value] of Object.entries(secrets)) assert.ok(!accessLog.includes(value), `the access log must not hold ${name}`);
  await checkUnanswered(loggedPorts, true);
  // The optional origin secret. Off (as so far), a request carrying the header anyway is served as before.
  assert.equal((await get(https, loggedPorts.https, ca, '/healthz', 'application/json', undefined,
    { 'x-origin-secret': secret(16) })).status, 200, 'with the origin secret off, the header changes nothing');
  // On, with two values while changing it (spaces around the comma are ignored): only a request carrying one of them
  // passes, the app's own health check doesn't go through Caddy, and neither Caddy log keeps a value.
  const origin = { current: secret(32), next: secret(32), wrong: secret(32) };
  compose(['up', '-d', '--wait', '--wait-timeout', '90', '--no-deps', 'caddy'],
    { env: { ...env, CADDY_ACCESS_LOG: 'stderr', CLOUDFLARE_ORIGIN_SECRET: `${origin.current}, ${origin.next}` } });
  const guarded = publishedPorts();
  const originGet = (protocol, port, path, value, agent) => get(protocol, port, ca, path, 'application/json', undefined,
    { 'user-agent': agent, ...(value === undefined ? {} : { 'x-origin-secret': value }) });
  const guardedBy = Date.now() + 60_000;
  while ((await originGet(https, guarded.https, '/healthz', origin.current, 'origin-wait').catch(() => undefined))?.status !== 200) {
    assert.ok(Date.now() < guardedBy, 'Caddy must serve again with the origin secret on');
    await pause();
  }
  const originCases = [
    [origin.current, 200], [origin.next, 200], [undefined, 403], [origin.wrong, 403], ['', 403],
    [`${origin.current},${origin.next}`, 403], [origin.current.slice(1), 403],
  ];
  const originAgents = [];
  for (const [index, [value, expected]] of originCases.entries()) {
    for (const path of ['/healthz', '/.well-known/plaingym-origin']) {
      const agent = `origin-${index}-${originAgents.length}`;
      assert.equal((await originGet(https, guarded.https, path, value, agent)).status, expected,
        `origin secret case ${index} on ${path}`);
      originAgents.push(agent);
    }
  }
  // Plain HTTP still only redirects (certificate challenges are answered before any route).
  assert.equal((await originGet(http, guarded.http, '/healthz', undefined, 'origin-http')).status, 308);
  compose(['exec', '-T', 'app', 'node', '/app/deploy/healthcheck.mjs']);
  assert.equal(docker(['inspect', '--format', '{{.State.Health.Status}}', compose(['ps', '-q', 'app']).trim()]).trim(), 'healthy',
    'the app container stays healthy with the origin secret on');
  // A request that passes the check while the app is down reaches Caddy's error log; one that fails it doesn't.
  compose(['stop', 'app']);
  assert.equal((await originGet(https, guarded.https, '/healthz', origin.current, 'origin-down')).status, 502);
  assert.equal((await originGet(https, guarded.https, '/healthz', origin.wrong, 'origin-down-refused')).status, 403);
  const originLoggedBy = Date.now() + 30_000;
  let originLines;
  for (;;) {
    originLines = caddyLines();
    const agents = new Set(jsonEntries(originLines).map((entry) => entry.request?.headers?.['User-Agent']?.[0]));
    if ([...originAgents, 'origin-down', 'origin-down-refused'].every((agent) => agents.has(agent))
      && jsonEntries(originLines).some((entry) => entry.logger?.startsWith('http.log.error')
        && entry.request?.headers?.['User-Agent']?.[0] === 'origin-down')) break;
    assert.ok(Date.now() < originLoggedBy, 'every origin secret request must reach the access log, and the 502 the error log');
    await pause();
  }
  const originSent = { ...origin, truncated: origin.current.slice(1) };
  const originLeaks = originLines.flatMap((line) => Object.entries(originSent).filter(([, value]) => line.includes(value))
    .map(([name]) => `${name} in ${line}`));
  assert.equal(originLeaks.length, 0, `no Caddy log line may hold an origin secret value:\n${originLeaks.join('\n')}`);
  compose(['up', '-d', '--wait', '--wait-timeout', '90', '--no-deps', 'app']);
  // Rollback availability is read-only and must terminate with Postgres down, including pool startup/cleanup.
  compose(['stop', 'postgres']);
  const checkStarted = Date.now();
  const snapshotCheck = spawnSync('docker', [...prefix, 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node',
    'app', '/app/maintenance.mjs', 'snapshot-check', randomUUID()],
  { env, encoding: 'utf8', timeout: 40_000, killSignal: 'SIGKILL', windowsHide: true });
  assert.ifError(snapshotCheck.error);
  assert.equal(snapshotCheck.status, 1, snapshotCheck.stderr);
  assert.ok(Date.now() - checkStarted < 40_000, 'snapshot-check must stop within its deadline with Postgres down');
  assert.match(snapshotCheck.stderr, /Snapshot availability check timed out|Maintenance command failed/);
  console.log('PASS: HTTPS, redirect, roles, boot migrations, forced RLS, image assets, first-boot shell and pack catalog, source link, gym-app CLI, hardening, memory caps, restart, job retry, access log redaction, error log redaction, origin secret header.');
} catch (error) {
  try { console.error(compose(['logs', '--no-color', '--tail', '30', 'app'])); }
  catch { /* Preserve the original failure if diagnostics are unavailable. */ }
  throw error;
} finally {
  try { compose(['down', '--volumes', '--remove-orphans'], { timeout: 120_000 }); }
  catch (error) { console.warn(`::warning::Could not remove smoke stack ${project}: ${error.message}`); }
  rmSync(temporary, { recursive: true, force: true });
}
