// SPDX-License-Identifier: AGPL-3.0-only
import type { BetterAuthOptions } from 'better-auth';
import { logError, logWarn } from '../../core/log.js';

// Each pattern starts a match only where a run of its characters starts (the lookbehind), so a long run with no
// address is scanned once, not again from every position in it; the matches are the same either way.
const address = /(?<![^\s@<>"'(),;:])[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g;
// An address percent-encoded in a URL (`member%40example.test`); it stops at the URL's own separators.
const encodedAddress = /(?<![^\s@<>"'(),;:&=?/])[^\s@<>"'(),;:&=?/]+%40[^\s@<>"'(),;:&=?/]+/gi;
// The library also passes a query error's message as the message itself; its bound parameters start on this line.
const boundParameters = /\r?\nparams:/;
const longestMessage = 300;

const plainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
};

/**
 * The error a call describes and the index of the argument it came from (-1 for the message): the message when it
 * is an error, else the first error argument, else the `error` or `cause` error of the first plain-object argument.
 */
function errorOf(message: unknown, args: readonly unknown[]): { error?: Error; from?: number } {
  if (message instanceof Error) return { error: message, from: -1 };
  const index = args.findIndex((value) => value instanceof Error);
  if (index >= 0) return { error: args[index] as Error, from: index };
  const object = args.findIndex(plainObject);
  if (object < 0) return {};
  const { error, cause } = args[object] as Record<string, unknown>;
  const found = error instanceof Error ? error : cause instanceof Error ? cause : undefined;
  return found === undefined ? {} : { error: found, from: object };
}

/**
 * Better Auth's warnings and errors as structured log lines. The message is kept without a query's bound parameters,
 * with addresses (literal or percent-encoded) replaced and cut to length; an error given as the message is logged by
 * its name. The error `errorOf` finds is described by `describeError`; every other argument is dropped, because it
 * can hold personal data, tokens or a request. Never throws.
 */
export const authLibraryLogger = {
  level: 'warn',
  log(level, message, ...args: unknown[]) {
    if (level !== 'warn' && level !== 'error') return;
    try {
      // The library's type says string, but an error passed as the message reaches here too.
      const raw: unknown = message;
      const { error, from } = errorOf(raw, args);
      const said = raw instanceof Error ? raw.name : String(raw);
      const text = (said.split(boundParameters)[0] ?? '').replace(address, '[address]').replace(encodedAddress, '[address]')
        .slice(0, longestMessage);
      const fields = { message: text, dropped: args.length - (from === undefined || from < 0 ? 0 : 1) };
      if (level === 'error') logError('auth.library_error', fields, error);
      else logWarn('auth.library_warning', fields, error);
    } catch {
      // A line that can't be written is lost: logging never fails the request that caused it.
    }
  },
} satisfies NonNullable<BetterAuthOptions['logger']>;
