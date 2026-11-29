// SPDX-License-Identifier: AGPL-3.0-only
/**
 * True when the value holds a control character (U+0000 to U+001F, U+007F to U+009F), a line or paragraph
 * separator (U+2028, U+2029), or a bidirectional embedding, override or isolate (U+202A to U+202E,
 * U+2066 to U+2069), which no name or phone number needs: the last two would show the text reversed.
 * Right-to-left text needs none of them. Written with escapes so no such character appears in the source.
 */
export const hasControlCharacter = (value: string) => /[\p{Cc}\p{Zl}\p{Zp}\u{202A}-\u{202E}\u{2066}-\u{2069}]/u.test(value);
