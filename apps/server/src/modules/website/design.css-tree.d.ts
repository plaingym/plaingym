// SPDX-License-Identifier: AGPL-3.0-only
// css-tree's parser, walker and generator entry points carry no types of their own: each default export is the main
// entry's function of the same name. Importing them alone keeps the lexer and its syntax data out of the server bundle.
declare module 'css-tree/parser' {
  import type { parse } from 'css-tree';
  const parser: typeof parse;
  export default parser;
}
declare module 'css-tree/walker' {
  import type { walk } from 'css-tree';
  const walker: typeof walk;
  export default walker;
}
declare module 'css-tree/generator' {
  import type { generate } from 'css-tree';
  const generator: typeof generate;
  export default generator;
}
