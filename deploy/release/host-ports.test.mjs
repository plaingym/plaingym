// SPDX-License-Identifier: AGPL-3.0-only
// The install tests' host ports (deploy/test/host-ports.mjs). node --test deploy/release/host-ports.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { platform } from 'node:process';
import { test } from 'node:test';
import { firstUp, heldOnOtherLoopback, holding, waitForPortsFree } from '../test/host-ports.mjs';

const listening = (port) => `LISTEN 0 4096 0.0.0.0:${port} 0.0.0.0:* users:(("holder",pid=42,fd=3))`;

test('a listener or a connection from the port holds it; a closed connection and a peer port do not', () => {
  const held = [listening(443), 'ESTAB 0 0 10.1.0.4:443 20.0.0.1:443', 'LISTEN 0 4096 [::]:80 [::]:*'];
  const free = ['TIME-WAIT 0 0 10.1.0.4:443 20.0.0.1:5000', 'FIN-WAIT-2 0 0 127.0.0.1:443 127.0.0.1:33584',
    'ESTAB 0 0 10.1.0.4:50000 20.0.0.1:443', listening(8443), ''];
  assert.deepEqual(holding([...held, ...free].join('\n'), [80, 443]), held);
});

test('a listener on another loopback address is published beside; one on every address or on 127.0.0.1 is not', async () => {
  const proxy = 'LISTEN 0 4096 127.0.0.2:443 0.0.0.0:* users:(("proxy",pid=7,fd=4))';
  assert.equal(heldOnOtherLoopback([80, 443], () => proxy), true);
  for (const address of ['0.0.0.0', '127.0.0.1', '10.1.0.4'])
    assert.equal(heldOnOtherLoopback([443], () => `LISTEN 0 4096 ${address}:443 0.0.0.0:*`), false, address);
  await waitForPortsFree([443], { beside: true, list: () => proxy });
  // A connection the proxy took is on its address too, so it doesn't stop a publish on 127.0.0.1; one there does.
  const taken = 'ESTAB 0 0 127.0.0.2:443 127.0.0.1:51234';
  await waitForPortsFree([443], { beside: true, limit: 10, every: 1, list: () => `${proxy}\n${taken}` });
  assert.equal(heldOnOtherLoopback([443], () => taken), false);
  await assert.rejects(waitForPortsFree([443], { beside: true, limit: 10, every: 1, list: () => 'ESTAB 0 0 127.0.0.1:443 127.0.0.1:51234' }), /127\.0\.0\.1:443/);
  await assert.rejects(waitForPortsFree([443], { beside: true, limit: 10, every: 1, list: () => `${proxy}\n${listening(443)}` }), /pid=42/);
  await assert.rejects(waitForPortsFree([443], { limit: 10, every: 1, list: () => proxy }), /pid=7/);
});

test('the wait ends once the port is free, and names the holder when it never is', async () => {
  let reads = 0;
  await waitForPortsFree([443], { every: 1, list: () => (++reads < 3 ? listening(443) : '') });
  assert.equal(reads, 3);
  await assert.rejects(waitForPortsFree([443], { limit: 10, every: 1, list: () => listening(443) }), /holder",pid=42/);
});

// The real sockets: a listener of this test's own on a port the system picks.
test('a port held for a moment is waited for, and one held for good fails with its holder', { skip: platform !== 'linux' }, async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(waitForPortsFree([port], { limit: 100, every: 20 }), new RegExp(`:${port} .*pid=${process.pid}`));
    setTimeout(() => server.close(), 200);
    await waitForPortsFree([port], { limit: 10_000, every: 50 });
    assert.equal(server.listening, false);
  } finally {
    if (server.listening) server.close();
  }
});

/** A start that fails with each of `errors` in turn, then succeeds; counts its attempts and resets. */
function starting(errors) {
  const seen = { ups: 0, resets: 0 };
  const up = () => {
    const stderr = errors[seen.ups++];
    if (stderr) throw Object.assign(new Error('Command failed'), { stderr });
  };
  return { seen, run: (extra = {}) => firstUp(up, { ports: [443], reset: () => { seen.resets += 1; }, wait: async () => {}, report: () => 'holders', ...extra }) };
}
const taken = 'failed to bind host port for 0.0.0.0:443: address already in use';

test('only a taken port is retried, at most twice', async () => {
  const once = starting([taken]);
  await once.run();
  assert.deepEqual(once.seen, { ups: 2, resets: 1 });
  const always = starting([taken, taken, taken, taken]);
  await assert.rejects(always.run(), { stderr: taken });
  assert.deepEqual(always.seen, { ups: 3, resets: 2 });
  const other = starting(['no such image']);
  await assert.rejects(other.run(), { stderr: 'no such image' });
  assert.deepEqual(other.seen, { ups: 1, resets: 0 });
  const unpublished = starting([taken]);
  await assert.rejects(unpublished.run({ ports: [] }), { stderr: taken });
  assert.deepEqual(unpublished.seen, { ups: 1, resets: 0 });
});

test('a port that stays held fails before the start, after the report', async () => {
  const { seen, run } = starting([]);
  let reported = false;
  await assert.rejects(run({ wait: async () => { throw new Error('still held'); }, report: () => { reported = true; return ''; } }), /still held/);
  assert.equal(reported, true);
  assert.equal(seen.ups, 0);
});
