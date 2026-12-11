// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { openHealthPage, retryableRequest, retryNetworkChange, watchRequests } from './retry.mjs';

const failure = (path = '/api/members') => ({ path, method: 'GET', error: 'net::ERR_NETWORK_CHANGED' });
function state(extra = {}) {
  return { method: 'GET', path: '/api/members', failedRequests: [], errors: [], pause: async () => {}, ...extra };
}
const origin = 'https://gym.localhost';
const closed = 'net::ERR_CONNECTION_CLOSED';

/** A watched page whose requests the test sends, answers and fails, emitting Playwright's events. */
function walk() {
  const page = new EventEmitter(), mainFrame = {};
  page.mainFrame = () => mainFrame;
  const options = state({ path: '/admin' });
  const pending = watchRequests(page, options);
  const send = (path, { navigation = false, frame = mainFrame } = {}) => {
    const request = { url: () => origin + path, method: () => 'GET', isNavigationRequest: () => navigation, frame: () => frame };
    page.emit('request', request);
    return request;
  };
  const answer = (request, status = 200) => {
    const response = { url: request.url, status: () => status, ok: () => status < 400, request: () => request };
    page.emit('response', response);
    page.emit('requestfinished', request);
    return response;
  };
  const fail = (request, errorText) => {
    request.failure = () => ({ errorText });
    page.emit('requestfailed', request);
  };
  const open = (path = '/admin') => answer(send(path, { navigation: true }));
  const waiting = () => [...pending].map(request => new URL(request.url()).pathname);
  const unrecovered = (first = 0) => options.failedRequests.slice(first).filter(entry => !entry.recovered);
  return { page, options, send, answer, fail, open, waiting, unrecovered };
}

test('a request left pending by an abandoned load attempt does not fail the next attempt', async () => {
  const { options, send, answer, fail, open, waiting, unrecovered } = walk();
  let calls = 0;
  await retryNetworkChange(async firstFailure => {
    if (++calls === 1) {
      open();
      send('/api/demo');
      fail(send('/assets/page.js'), 'net::ERR_NETWORK_CHANGED');
      throw new Error('page assertion timed out');
    }
    assert.deepEqual(waiting(), ['/api/demo']);
    const navigation = send('/admin', { navigation: true });
    // The abandoned document is still there while the navigation is on its way.
    send('/api/session');
    answer(navigation);
    answer(send('/assets/page.js'));
    answer(send('/api/demo'));
    assert.deepEqual(waiting(), []);
    assert.deepEqual(unrecovered(firstFailure), []);
  }, options);
  assert.equal(calls, 2);
  assert.deepEqual(unrecovered(), []);
});
test('only a new main document drops the requests the page is waiting for', () => {
  const { send, answer, open, waiting } = walk();
  open();
  send('/api/health');
  answer(send('/frame', { navigation: true, frame: {} }));
  answer(send('/assets/page.js'));
  assert.deepEqual(waiting(), ['/api/health']);
});
for (const [name, breakRequest, expected] of [
  ['transport error', ({ fail }, request) => fail(request, 'net::ERR_CONNECTION_RESET'), { method: 'GET', error: 'net::ERR_CONNECTION_RESET' }],
  ['closed connection', ({ fail }, request) => fail(request, closed), { method: 'GET', error: closed }],
  ['HTTP error', ({ answer }, request) => answer(request, 500), { status: 500 }],
]) test(`a request failing on the loaded page still fails the walk: ${name}`, async () => {
  const page = walk();
  let calls = 0;
  await assert.rejects(retryNetworkChange(async firstFailure => {
    calls++;
    page.open();
    breakRequest(page, page.send('/api/dashboard'));
    assert.deepEqual(page.unrecovered(firstFailure), [], 'page requests succeed');
  }, page.options), /page requests succeed/);
  assert.equal(calls, 1);
  assert.deepEqual(page.unrecovered(), [{ path: '/api/dashboard', ...expected }]);
});

/** A first navigation that ends with the given errors in turn, then answers. */
function healthNavigation(errors, { event = true } = {}) {
  const watched = walk();
  let calls = 0;
  watched.page.goto = async url => {
    assert.equal(url, `${origin}/healthz`);
    const request = watched.send('/healthz', { navigation: true });
    const error = errors[calls++];
    if (!error) return watched.answer(request);
    if (event) watched.fail(request, error);
    throw new Error(`page.goto: ${error} at ${url}`);
  };
  return { ...watched, calls: () => calls, run: () => openHealthPage(watched.page, origin, watched.options) };
}
for (const event of [true, false]) {
  test(`a first health navigation closed once is retried and passes${event ? '' : ' without its requestfailed event'}`, async () => {
    const navigation = healthNavigation([closed], { event });
    await navigation.run();
    assert.equal(navigation.calls(), 2);
    assert.deepEqual(navigation.options.failedRequests,
      [{ path: '/healthz', method: 'GET', error: closed, navigation: true, recovered: true }]);
  });
}
test('a health page that never loads still fails the walk', async () => {
  const navigation = healthNavigation([closed, closed, closed, closed]);
  await assert.rejects(navigation.run(), /ERR_CONNECTION_CLOSED/);
  assert.equal(navigation.calls(), 3);
  assert.equal(navigation.unrecovered().length, 3);
});
for (const sequence of [[closed, 'net::ERR_NETWORK_CHANGED'], ['net::ERR_NETWORK_CHANGED', closed, closed]]) {
  test(`a health navigation's closed connections and network change each keep their own retries: ${sequence.join(', ')}`, async () => {
    const navigation = healthNavigation(sequence);
    await navigation.run();
    assert.equal(navigation.calls(), sequence.length + 1);
  });
}
test('a health navigation retries a second network change after a closed connection no further', async () => {
  const changed = 'net::ERR_NETWORK_CHANGED';
  const navigation = healthNavigation([changed, closed, changed]);
  await assert.rejects(navigation.run(), /ERR_NETWORK_CHANGED/);
  assert.equal(navigation.calls(), 3);
});
test('the first health navigation retries no other transport error', async () => {
  const navigation = healthNavigation(['net::ERR_CONNECTION_REFUSED']);
  await assert.rejects(navigation.run(), /ERR_CONNECTION_REFUSED/);
  assert.equal(navigation.calls(), 1);
});
test('a closed connection is retried for no other request', async () => {
  for (const [path, navigation] of [['/healthz', false], ['/admin', true], ['/api/health', false]]) {
    for (const event of [true, false]) {
      let calls = 0;
      const options = state({ path, navigation });
      await assert.rejects(retryNetworkChange(async () => {
        calls++;
        if (event) options.failedRequests.push({ path, method: 'GET', error: closed, ...(navigation && { navigation }) });
        throw new Error(closed);
      }, options), /ERR_CONNECTION_CLOSED/);
      assert.equal(calls, 1, `${path} ${event}`);
    }
  }
});
test('retries navigation errors without waiting for a requestfailed event', async () => {
  const options = state({ path: '/healthz' });
  let calls = 0;
  assert.equal(await retryNetworkChange(async () => {
    if (++calls === 1) throw new Error('page.goto: net::ERR_NETWORK_CHANGED');
    return 'ok';
  }, options), 'ok');
  assert.equal(calls, 2);
  assert.deepEqual(options.failedRequests, [failure('/healthz')]);
});
test('retries fetch when its transport event arrives after evaluate rejects', async () => {
  let calls = 0;
  const options = state({ pause: async ms => { if (ms === 0 && calls === 1) options.failedRequests.push(failure()); } });
  assert.equal(await retryNetworkChange(async () => {
    if (++calls === 1) throw new TypeError('Failed to fetch');
    return 200;
  }, options), 200);
  assert.equal(calls, 2);
});
test('sign-in is the only POST eligible for a network-change retry and recovery', async () => {
  for (const path of ['/api/auth/sign-in/email', '/api/members']) {
    let calls = 0;
    const options = state({ method: 'POST', path });
    const operation = async () => {
      if (++calls === 1) {
        options.failedRequests.push({ ...failure(path), method: 'POST' });
        throw new TypeError('Failed to fetch');
      }
      return 200;
    };
    assert.equal(retryableRequest({ ...failure(path), method: 'POST' }), path === '/api/auth/sign-in/email');
    if (path === '/api/auth/sign-in/email') assert.equal(await retryNetworkChange(operation, options), 200);
    else await assert.rejects(retryNetworkChange(operation, options), /Failed to fetch/);
    assert.equal(calls, path === '/api/auth/sign-in/email' ? 2 : 1);
  }
});
test('page loads retry only when every failed request is eligible', async () => {
  let calls = 0;
  const options = state();
  await retryNetworkChange(async () => {
    if (++calls === 1) {
      options.failedRequests.push(failure('/api/dashboard'), failure('/api/health'));
      throw new Error('page assertion timed out');
    }
  }, options);
  assert.equal(calls, 2);
});
for (const [name, failures, errors, message] of [
  ['HTTP error', [{ path: '/api/health', status: 500 }], [], 'HTTP 500'],
  ['timeout', [], [], 'Timeout 15000ms exceeded'],
  ['another transport error', [{ ...failure(), error: 'net::ERR_CONNECTION_RESET' }], [], 'Failed to fetch'],
  ['browser exception', [failure()], ['Uncaught TypeError'], 'net::ERR_NETWORK_CHANGED'],
  ['mixed HTTP and network failures', [failure(), { path: '/api/health', status: 500 }], [], 'net::ERR_NETWORK_CHANGED'],
  ['mixed transport failures', [failure(), { ...failure(), error: 'net::ERR_ABORTED' }], [], 'net::ERR_NETWORK_CHANGED'],
]) test(`does not retry ${name}`, async () => {
  let calls = 0;
  const options = state({ errors });
  const error = new Error(message);
  await assert.rejects(retryNetworkChange(async () => {
    calls++;
    options.failedRequests.push(...failures);
    throw error;
  }, options), actual => actual === error);
  assert.equal(calls, 1);
});
test('a network change is retried once, never twice', async () => {
  let calls = 0;
  const options = state();
  await assert.rejects(retryNetworkChange(async () => {
    calls++;
    options.failedRequests.push(failure());
    throw new Error('net::ERR_NETWORK_CHANGED');
  }, options), /ERR_NETWORK_CHANGED/);
  assert.equal(calls, 2);
});
