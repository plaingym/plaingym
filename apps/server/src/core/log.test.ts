// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeError, logWarn, setLogSink } from './log.js';

let lines: string[] = [];
let previous: ReturnType<typeof setLogSink>;
beforeEach(() => { lines = []; previous = setLogSink((line) => { lines.push(line); }); });
afterEach(() => { setLogSink(previous); });
const only = () => { expect(lines).toHaveLength(1); return JSON.parse(lines[0]!) as Record<string, unknown>; };

describe('logWarn', () => {
  it('writes a warning without an error field when it has no error', () => {
    logWarn('test.warning', { reason: 'x' });
    const line = only();
    expect(line).toMatchObject({ level: 'warn', event: 'test.warning', reason: 'x' });
    expect(Object.keys(line).sort()).toEqual(['event', 'level', 'reason', 'time']);
  });

  it('describes an error the way logError does, at warning level, without its message', () => {
    const error = Object.assign(new TypeError('member@example.test'), { code: 'E_TEST' });
    logWarn('test.warning', {}, error);
    expect(only()).toEqual(expect.objectContaining({ level: 'warn', event: 'test.warning', error: describeError(error) }));
    expect(lines[0]).toContain('"name":"TypeError"');
    expect(lines[0]).toContain('"code":"E_TEST"');
    expect(lines[0]).not.toContain('member@example.test');
  });
});
