// SPDX-License-Identifier: AGPL-3.0-only
// Request paths that the router or the Node server once read differently from the checks guarding them
// (GHSA-h7mg-cq63-vhpq in hono, GHSA-jpvv-r467-5p4w in @hono/node-server), sent to the app as the process serves it.
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { operatorDocumentContract } from '@plaingym/shared/contracts';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { listen } from '../listen.js';
import { startRuntime, type Runtime } from './runtime.js';

const database = useTestDatabase(), factory = createFactories(database);
const install = 'install.paths.example.test', gymHost = 'gym.paths.example.test';
const token = 'path-checks-operator-token-with-32-characters';
let runtime: Runtime, server: ReturnType<typeof listen>, port: number;

beforeAll(async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  const gymId = uuidv7();
  await factory('gyms', gymId); await factory('gymDomains', gymId, { hostname: gymHost, verifiedAt: new Date() });
  runtime = await startRuntime({ DATABASE_URL: database.appUrl, APP_ENCRYPTION_KEY: 'cd'.repeat(32), TENANCY: 'multi',
    NODE_ENV: 'production', AUTH_SECRET: 'path-checks-runtime-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'off',
    PUBLIC_ORIGIN: `https://${install}`, SETUP_TOKEN: 'path-checks-setup-token-with-32-characters', SMTP_HOST: 'smtp.example.test',
    SMTP_FROM: 'gym@example.test', UPLOADS_S3_BUCKET: 'path-checks-uploads', UPLOADS_S3_ENDPOINT: 'https://storage.example.test',
    UPLOADS_S3_ACCESS_KEY_ID: 'test', UPLOADS_S3_SECRET_ACCESS_KEY: 'test', OPERATOR_API_TOKEN: token });
  let ready: (info: AddressInfo) => void = () => {};
  const listening = new Promise<AddressInfo>((resolve) => { ready = resolve; });
  server = listen({ fetch: runtime.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => ready(info));
  port = (await listening).port;
});
afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await runtime?.stop();
  vi.restoreAllMocks();
});

/** Send one request with its request-target exactly as written, so no client library normalizes it, and read the status. */
async function send(target: string, headers: Record<string, string>, method = 'GET', body = ''): Promise<number> {
  const socket = connect(port, '127.0.0.1');
  // Fail on the request that got no answer rather than on the test's own timeout.
  socket.setTimeout(10_000, () => socket.destroy(new Error(`no answer to ${target} within 10 seconds`)));
  await once(socket, 'connect');
  const lines = [`${method} ${target} HTTP/1.1`, 'connection: close', `content-length: ${Buffer.byteLength(body)}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
  let received = '';
  socket.setEncoding('utf8').on('data', (chunk: string) => { received += chunk; });
  const closed = once(socket, 'close');
  // The server closes the connection once it has answered (`connection: close`).
  socket.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
  await closed;
  const status = /^HTTP\/1\.1 (\d{3}) /.exec(received)?.[1];
  if (!status) throw new Error(`no response to ${target}: ${received}`);
  return Number(status);
}

// Holds whichever router Hono's default router settles on for the app's routes.
it('runs the CSRF check mounted on every path for a path with an encoded line terminator', async () => {
  const post = (path: string, origin: string) => send(path, { host: gymHost, origin, cookie: 'visitor=1',
    'content-type': 'application/json' }, 'POST', '{}');
  for (const terminator of ['%0A', '%0D', '%E2%80%A8', '%E2%80%A9']) {
    const path = `/api/members${terminator}`;
    // From the gym's own origin the request passes the check and reaches the not-found answer.
    expect(await post(path, `https://${gymHost}`), path).toBe(404);
    // From another origin the check refuses it before then.
    expect(await post(path, 'https://elsewhere.example.test'), path).toBe(403);
  }
});

it('never lets a backslash before api/operator reach an operator handler', async () => {
  const bearer = { authorization: `Bearer ${token}` };
  const path = operatorDocumentContract.path;
  // The plain path: refused without the token, served with it.
  expect(await send(path, { host: install })).toBe(401);
  expect(await send(path, { host: install, ...bearer })).toBe(200);
  // A backslash in the query string isn't part of the path, so it is still served.
  expect(await send(`${path}?q=\\`, { host: install, ...bearer })).toBe(200);
  // A proxy rule on the plain prefix doesn't match these, so the server must not read them as the plain path.
  for (const target of [path.replace('/api/', '/api\\'), `/x\\..${path}`, `/public\\..\\${path.slice(1)}`]) {
    expect(await send(target, { host: install }), target).toBe(400);
    expect(await send(target, { host: install, ...bearer }), target).toBe(400);
  }
});
