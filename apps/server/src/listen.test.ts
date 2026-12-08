// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from 'hono';
import { connect, type AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, it, type TestContext } from 'vitest';
import { listen } from './listen.js';
import { shutdown } from './shutdown.js';

/** Longer than Node's own idle timeout and its buffer (5 s + 1 s). */
const PAST_NODE_DEFAULT = 6_500;

const app = new Hono()
  .post('/echo', async (c) => c.text(`got ${await c.req.text()}`))
  .post('/slow', async (c) => { await sleep(Number(c.req.query('ms'))); return c.text('done'); })
  .get('/unread', (c) => c.text('ignored'))
  .post('/refuse', (c) => c.text('refused', 413));

/** The server as the process starts it, with one raw connection to it, so no client library decides when to reuse it. */
async function start({ onTestFinished }: TestContext) {
  let ready: (info: AddressInfo) => void = () => {};
  const listening = new Promise<AddressInfo>((resolve) => { ready = resolve; });
  const server = listen({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => ready(info));
  const socket = connect((await listening).port, '127.0.0.1');
  onTestFinished(() => {
    socket.destroy();
    if (server.listening) server.close();
  });
  let received = '', closedAt: number | undefined;
  socket.setEncoding('utf8').on('data', (chunk: string) => { received += chunk; }).on('error', () => {});
  const closed = new Promise<number>((resolve) => { socket.once('close', () => resolve(closedAt = Date.now())); });
  await new Promise<void>((resolve) => { socket.once('connect', () => resolve()); });
  /** Wait for the response text, or fail when the connection closes without it. */
  async function answer(text: string) {
    while (!received.includes(text)) {
      if (closedAt !== undefined) throw new Error(`connection closed without ${text}: ${received}`);
      await sleep(10);
    }
    received = '';
  }
  return { server, socket, closed, answer };
}
const post = (path: string, body = '') => `POST ${path} HTTP/1.1\r\nHost: gym.test\r\nContent-Length: ${body.length}\r\n\r\n${body}`;

describe.concurrent('listen', () => {
  it('answers a POST on a connection left idle past six seconds', async (test) => {
    const { socket, answer } = await start(test);
    socket.write(post('/echo', 'one')); await answer('got one');
    await sleep(PAST_NODE_DEFAULT);
    socket.write(post('/echo', 'two')); await answer('got two');
  }, 20_000);

  it('keeps a connection open when a body finishes after its response', async (test) => {
    const { socket, answer } = await start(test);
    socket.write('POST /refuse HTTP/1.1\r\nHost: gym.test\r\nContent-Length: 4\r\n\r\nab'); await answer('refused');
    socket.write('cd');
    await sleep(PAST_NODE_DEFAULT);
    socket.write(post('/echo', 'two')); await answer('got two');
  }, 20_000);

  it('cuts off unfinished headers on a reused connection as soon as Node does by default', async (test) => {
    const { expect } = test, { socket, answer, closed } = await start(test);
    socket.write(post('/echo', 'one')); await answer('got one');
    await sleep(PAST_NODE_DEFAULT);
    const sent = Date.now();
    socket.write('POST /echo HTTP/1.1\r\nHost: gy');
    expect(await closed - sent).toBeLessThan(8_000);
  }, 25_000);

  it('answers a slow request whose headers arrived in two parts on a reused connection', async (test) => {
    const { socket, answer } = await start(test);
    socket.write(post('/echo', 'one')); await answer('got one');
    const request = post('/slow?ms=7000');
    socket.write(request.slice(0, 20)); await sleep(100);
    socket.write(request.slice(20)); await answer('done');
  }, 20_000);

  it('does not hold a connection whose body stops after the response', async (test) => {
    const { expect } = test, { socket, answer, closed } = await start(test);
    socket.write(post('/echo', 'one')); await answer('got one');
    // A GET, whose unread body nothing else cleans up.
    socket.write('GET /unread HTTP/1.1\r\nHost: gym.test\r\nContent-Length: 10\r\n\r\nab'); await answer('ignored');
    const answered = Date.now();
    expect(await closed - answered).toBeLessThan(8_000);
  }, 20_000);

  it('shuts down promptly with an idle connection open', async (test) => {
    const { expect } = test, { server, socket, answer, closed } = await start(test);
    socket.write(post('/echo', 'one')); await answer('got one');
    const began = Date.now();
    await new Promise<void>((resolve) => { shutdown({ server, runtime: { async stop() { resolve(); } } })(); });
    await closed;
    expect(Date.now() - began).toBeLessThan(1_000);
  }, 20_000);

  it('shuts down after a request in flight no later than Node does by default', async (test) => {
    const { expect } = test, { server, socket, answer } = await start(test);
    socket.write(post('/slow?ms=500'));
    await sleep(100);
    const began = Date.now();
    const stopped = new Promise<void>((resolve) => { shutdown({ server, runtime: { async stop() { resolve(); } } })(); });
    await answer('done'); await stopped;
    expect(Date.now() - began).toBeLessThan(8_000);
  }, 20_000);
});
