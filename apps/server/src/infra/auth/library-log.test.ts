// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- The test raises Drizzle's query error; it builds no SQL and names no table.
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { setLogSink } from '../../core/log.js';
import { authLibraryLogger } from './library-log.js';

const { log } = authLibraryLogger;
const email = 'member@example.test';
const query = 'select "id" from "auth_user" where "email" = $1';
let lines: string[] = [];
let previous: ReturnType<typeof setLogSink>;
beforeEach(() => { lines = []; previous = setLogSink((line) => { lines.push(line); }); });
afterEach(() => { setLogSink(previous); });
// The library's type says the message is a string, but it can pass an error there.
const asMessage = (error: Error) => error as unknown as string;
const only = () => { expect(lines).toHaveLength(1); return JSON.parse(lines[0]!) as Record<string, unknown>; };

describe('authLibraryLogger', () => {
  it('asks the library for warnings and errors', () => { expect(authLibraryLogger.level).toBe('warn'); });

  it('describes a query error without its bound parameters', () => {
    const error = new DrizzleQueryError(query, [email]);
    expect(error.message).toContain(`params: ${email}`);
    log('error', 'Failed to create session', error);
    expect(only()).toMatchObject({ event: 'auth.library_error', level: 'error', message: 'Failed to create session', dropped: 0,
      error: { name: error.name, query } });
    expect(lines[0]).not.toContain(email);
  });

  it('drops the bound parameters of a query error passed as the message', () => {
    log('error', new DrizzleQueryError(query, [email, 'secret-token-value']).message);
    expect(only()).toMatchObject({ message: `Failed query: ${query}` });
    expect(lines[0]).not.toContain('secret-token-value');
    expect(lines[0]).not.toContain(email);
  });

  it('replaces addresses in a warning', () => {
    log('warn', `User ${email} not found`);
    expect(only()).toMatchObject({ event: 'auth.library_warning', level: 'warn', message: 'User [address] not found', dropped: 0 });
  });

  it('records a warning that carries an error with the error, at warning level', () => {
    log('warn', 'x', 'extra', new Error(email), new Error('second'));
    expect(only()).toMatchObject({ event: 'auth.library_warning', level: 'warn', dropped: 2, error: { name: 'Error' } });
    expect(lines[0]).not.toContain(email);
    expect(lines[0]).not.toContain('second');
    lines = [];
    log('warn', 'w', new Error('e'));
    expect(only()).toMatchObject({ event: 'auth.library_warning', level: 'warn', message: 'w', dropped: 0, error: { name: 'Error' } });
    expect(lines[0]).not.toContain('"e"');
    lines = [];
    log('warn', 'w');
    const line = only();
    expect(line).toMatchObject({ event: 'auth.library_warning', level: 'warn', message: 'w', dropped: 0 });
    expect(line).not.toHaveProperty('error');
  });

  it('describes an error passed as the message by its name, without its text', () => {
    log('error', asMessage(new TypeError(`x ${email}`)));
    expect(only()).toMatchObject({ event: 'auth.library_error', level: 'error', message: 'TypeError', dropped: 0, error: { name: 'TypeError' } });
    expect(lines[0]).not.toContain(email);
    lines = [];
    log('error', asMessage(new TypeError('x')), { email }, 'extra');
    expect(only()).toMatchObject({ message: 'TypeError', dropped: 2, error: { name: 'TypeError' } });
    expect(lines[0]).not.toContain(email);
  });

  it('describes an error wrapped in a plain object as its error or cause', () => {
    log('error', 'Error parsing JSON', { error: new SyntaxError('bad') });
    expect(only()).toMatchObject({ message: 'Error parsing JSON', dropped: 0, error: { name: 'SyntaxError' } });
    expect(lines[0]).not.toContain('bad');
    lines = [];
    log('error', 'x', { cause: new RangeError(email) }, email);
    expect(only()).toMatchObject({ dropped: 1, error: { name: 'RangeError' } });
    expect(lines[0]).not.toContain(email);
    lines = [];
    log('error', 'x', { error: 'text' });
    const line = only();
    expect(line).toMatchObject({ dropped: 1 });
    expect(line).not.toHaveProperty('error');
    expect(lines[0]).not.toContain('text');
  });

  it('prefers an error argument to a wrapped one, and looks only into plain objects', () => {
    log('error', 'x', { error: new SyntaxError('wrapped') }, new RangeError('direct'));
    expect(only()).toMatchObject({ dropped: 1, error: { name: 'RangeError' } });
    lines = [];
    log('error', 'x', Object.assign(Object.create({ kind: 'request' }) as object, { error: new SyntaxError('y') }));
    const line = only();
    expect(line).toMatchObject({ dropped: 1 });
    expect(line).not.toHaveProperty('error');
    lines = [];
    log('error', 'x', Object.assign(Object.create(null) as object, { error: new SyntaxError('y') }));
    expect(only()).toMatchObject({ dropped: 0, error: { name: 'SyntaxError' } });
  });

  it('replaces percent-encoded addresses in any case', () => {
    log('warn', 'GET /x?email=member%40example.test&next=1');
    expect(only().message).toBe('GET /x?email=[address]&next=1');
    for (const encoded of ['MEMBER%40EXAMPLE.TEST', 'a%2Bb%40example.test', 'member%40Example.Test']) {
      lines = [];
      log('warn', `GET /x?email=${encoded}`);
      expect(only().message).toBe('GET /x?email=[address]');
    }
  });

  it('drops every argument that is not an error', () => {
    log('error', 'x', { email }, email);
    expect(only()).toMatchObject({ event: 'auth.library_error', dropped: 2 });
    expect(lines[0]).not.toContain(email);
  });

  it('replaces addresses before cutting a long message', () => {
    log('error', 'a'.repeat(1000));
    expect(only().message).toBe('a'.repeat(300));
    lines = [];
    log('error', `${'a '.repeat(145)}${email}`);
    expect(only().message).toBe(`${'a '.repeat(145)}[address]`.slice(0, 300));
  });

  it('scans a long caller-chosen message with no address in linear time', () => {
    // The library logs a rejected redirect as given; a request body can carry one of about 64 KB.
    const started = performance.now();
    log('error', `Invalid redirectURL: ${'a'.repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(only().message).toBe(`Invalid redirectURL: ${'a'.repeat(279)}`);
    lines = [];
    log('error', `${'a'.repeat(100_000)}@example.test ${'b'.repeat(100_000)}%40example.test`);
    expect(only().message).toBe('[address] [address]');
  });

  it('writes nothing for information and debug messages', () => {
    log('info', 'x', new Error('x'));
    log('debug', 'x');
    expect(lines).toEqual([]);
  });

  it('does not throw when the log cannot be written', () => {
    setLogSink(() => { throw new Error('sink'); });
    expect(() => log('error', 'x')).not.toThrow();
    expect(() => log('warn', 'x')).not.toThrow();
  });
});
