// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { checkDesignCss, designBaseCss, designGuardCss, sourceGuardCss, sourceGuardLayer } from './design.css.js';
import { designWarnings } from './design.warnings.js';

const assets = new Map([['hero.jpg', '0123456789abcdef0123456789abcdef.jpg'], ['brand.woff2', 'fedcba9876543210fedcba9876543210.woff2']]);
const refusal = (source: string) => {
  try { checkDesignCss(source, assets); }
  catch (error) { return (error as { code: string; details: { css: string[]; line?: string[] } }); }
  throw new Error('Expected a refusal');
};

describe('the app\'s own CSS around a design', () => {
  it('keeps the skip link off screen until focused in the guard, and in the base reset the design kit ships without it', () => {
    expect(designGuardCss).toContain('.pg-skip-link:not(:focus):not(#pg-keep){position:absolute;width:1px;height:1px;');
    expect(designBaseCss).toContain('.pg-skip-link:not(:focus){position:absolute;width:1px;height:1px;');
  });

  // What the rules do in a browser is `source-link.browser-check.mjs`'s; this holds what they rest on.
  it('guards the Source code strip in one layer of its own, every declaration important', () => {
    expect(sourceGuardCss.startsWith(`@layer ${sourceGuardLayer}{\n`)).toBe(true);
    expect(sourceGuardCss.endsWith('\n}\n')).toBe(true);
    const rules = sourceGuardCss.split('\n').slice(1, -2).filter((line) => !line.startsWith(':where(.pg-menu-panel)'));
    for (const line of rules) {
      const declarations = /^[^{}]+\{([^{}]+)\}$/.exec(line)?.[1];
      expect(declarations, line).toBeDefined();
      for (const declaration of declarations!.split(';')) expect(declaration, line).toMatch(/^[a-z-]+:.+!important$/);
    }
    expect(sourceGuardCss).toContain('body>.pg-source,body>.pg-source>li,body>.pg-source>li>a{all:initial!important}');
    expect(sourceGuardCss).toContain('html::before,html::after,body::before,body::after{z-index:-1!important}');
    // Without a position the `z-index` above wouldn't apply to these two.
    expect(sourceGuardCss).toContain('html::before,html::after{position:fixed!important}\nhead{display:none!important}');
  });

  it('keeps the open phone menu above the strip, by a rule a design outweighs', () => {
    // In the page's first layer and not important, so any design rule wins, in a layer or not.
    expect(sourceGuardCss).toContain('\n:where(.pg-menu-panel){max-height:max(50vh,calc(100vh - 100% - 45px),calc((100% - 75vh)*200));'
      + 'max-height:max(50dvh,calc(100dvh - 100% - 45px),calc((100% - 75dvh)*200));overflow-y:auto}\n');
    expect(designGuardCss).not.toContain('pg-menu-panel');
    // The strip's height, which the room is left for.
    expect(sourceGuardCss).toContain('min-height:45px!important');
  });
});

describe('a design stylesheet', () => {
  it.each([
    ['alone', '.pg-source{display:none}', 1],
    ['in a list', '.pg-footer,\n.pg-source a{color:#000}', 2],
    ['in a media query', '@media print{\n.pg-source{display:none}}', 2],
  ])('is accepted with a warning for the Source code strip, which styling does nothing to, %s', (_where, source, line) => {
    expect(checkDesignCss(source, assets).css).toContain('.pg-source');
    expect(designWarnings(source)).toEqual([{ kind: 'selector', name: '.pg-source', line }]);
  });

  it('rewrites each asset address to its content-hashed file and reports the names used', () => {
    const { css, uses } = checkDesignCss(`@font-face{font-family:Brand;src:url("brand.woff2") format("woff2")}
      .hero{background:url(./hero.jpg) center/cover;--accent:#c00}
      @media (min-width:640px){.hero{min-height:24rem}}
      body{font-family:Brand,system-ui;color:var(--accent)}`, assets);
    expect(css).toContain('url(assets/0123456789abcdef0123456789abcdef.jpg)');
    expect(css).toContain('url(assets/fedcba9876543210fedcba9876543210.woff2)');
    expect(css).not.toContain('hero.jpg');
    expect(css).toContain('@media (min-width:640px)');
    expect([...uses].sort()).toEqual(['brand.woff2', 'hero.jpg']);
  });

  it('keeps ordinary rules, strings and escaped class names', () => {
    const { css, uses } = checkDesignCss('.md\\:grid{display:grid}a::after{content:"Behavior: none"}', assets);
    expect(css).toContain('.md\\:grid{display:grid}');
    expect(uses.size).toBe(0);
  });

  it('keeps text in a string that reads like an address, and @namespace\'s url(), which loads nothing', () => {
    const quoted = checkDesignCss('a::after{content:"see url("}.b::before{content:"url(https://example.org/x.png)"}', assets);
    expect(quoted.css).toContain('content:"see url("');
    expect(quoted.uses.size).toBe(0);
    const spaced = checkDesignCss('@namespace svg url(http://www.w3.org/2000/svg);\nsvg|a{fill:red}.hero{background:url(hero.jpg)}', assets);
    expect(spaced.css).toContain('@namespace svg url(http://www.w3.org/2000/svg)');
    expect(spaced.css).toContain('url(assets/0123456789abcdef0123456789abcdef.jpg)');
    expect([...spaced.uses]).toEqual(['hero.jpg']);
    expect(checkDesignCss('@namespace url("http://www.w3.org/1999/xhtml");', assets).uses.size).toBe(0);
  });

  it('keeps an asset in image-set() with its file type', () => {
    const { css, uses } = checkDesignCss('.hero{background-image:image-set(url(hero.jpg) 1x type("image/jpeg"))}', assets);
    expect(css).toContain('image-set(url(assets/0123456789abcdef0123456789abcdef.jpg)1x type("image/jpeg"))');
    expect([...uses]).toEqual(['hero.jpg']);
  });

  it.each([
    ['an address after a @namespace rule', '@namespace svg url(http://www.w3.org/2000/svg);.a{background:url(https://example.org/x.png)}', 'url'],
    ['an address in a block after a @namespace prelude', '@namespace svg url(x) {.a{background:url(https://example.org/x.png)}}', 'url'],
    ['a function whose name ends in url', '.a{background:x-url("x.png")}', 'url'],
    ['a pseudo-class whose name ends in url', ':x-url(a){color:red}', 'url'],
    ['@import', '@import "other.css";', 'import'],
    ['@import with url()', '@import url(hero.jpg);', 'import'],
    ['@import in capitals', '@IMPORT "x.css";', 'import'],
    ['an escaped @import', '@\\69mport "x.css";', 'escape'],
    ['an external address', '.a{background:url(https://example.org/x.png)}', 'url'],
    ['a protocol-relative address', '.a{background:url(//example.org/x.png)}', 'url'],
    ['a data address', '.a{background:url(data:image/png;base64,AAAA)}', 'url'],
    ['a script address', '.a{background:url("javascript:alert(1)")}', 'url'],
    ['a file that is not an asset', '.a{background:url(missing.png)}', 'url'],
    ['a path outside the assets', '.a{background:url(../hero.jpg)}', 'url'],
    ['an address in a custom property', '.a{--bg:url(https://example.org/x.png);background:var(--bg)}', 'url'],
    ['an address in image-set()', '.a{background:image-set("https://example.org/x.png" 1x)}', 'url'],
    ['an address through var() in image-set()', ':root{--u:"/api/website/design/preview"}.a{background-image:image-set(var(--u) 1x)}', 'url'],
    ['var() in image-set() that would load nothing', '.a{background-image:image-set(var(--missing) 1x)}', 'url'],
    ['env() in image()', '.a{background:image(env(safe-area-inset-top))}', 'url'],
    ['attr() in cross-fade()', '.a{background:cross-fade(attr(data-a) 50%, url(hero.jpg))}', 'url'],
    ['var() deep in -webkit-image-set()', '.a{background:-webkit-image-set(calc(var(--n)) 1x)}', 'url'],
    ['a string deep in image-set()', '.a{background:image-set(x("https://example.org/x.png") 1x)}', 'url'],
    ['a custom function in image-set()', '@function --u(){result:"/api/website/design/preview"}.a{background-image:image-set(--u() 1x)}', 'url'],
    ['a custom function deep in image()', '.a{background:image(calc(--U()))}', 'url'],
    ['src()', '.a{background:src("https://example.org/x.png")}', 'url'],
    ['expression()', '.a{width:expression(alert(1))}', 'script'],
    ['an escaped expression()', '.a{width:\\65xpression(alert(1))}', 'escape'],
    ['behavior', '.a{behavior:url(hero.jpg)}', 'script'],
    ['an old browser hack of behavior', '.a{*behavior:url(hero.jpg)}', 'script'],
    ['-moz-binding', '.a{-moz-binding:url(hero.jpg)}', 'script'],
    ['an escaped property', '.a{\\62 ehavior:x}', 'escape'],
    ['the end of a style element', '.a{color:red}</style><script>alert(1)</script>', 'style_end'],
    ['the end of a style element in a comment', '/* </STYLE > */ .a{color:red}', 'style_end'],
    ['a declaration without a colon', '.a{color red}', 'parse'],
    ['a stray closing brace', '.a{color:red}}', 'parse'],
    ['a rule without a selector', '{color:red}', 'parse'],
    ['the guard\'s layer', '@layer pg-source-guard{.pg-source{display:none}}', 'layer'],
    ['the guard\'s layer in a list', '@layer theme, pg-source-guard;', 'layer'],
    ['a sublayer of the guard\'s layer', '@layer pg-source-guard.mine{.a{color:red}}', 'layer'],
    ['the guard\'s layer dotted under another', '@layer mine.pg-source-guard;', 'layer'],
    ['the guard\'s layer nested in another', '@layer mine{@layer pg-source-guard{.a{color:red}}}', 'layer'],
    ['the guard\'s layer in a media query', '@media screen{@layer pg-source-guard{.a{color:red}}}', 'layer'],
    ['the guard\'s layer nested in a style rule', '.a{@layer pg-source-guard;}', 'layer'],
    ['the guard\'s layer with the at-rule in capitals', '@LAYER pg-source-guard;', 'layer'],
    ['the guard\'s layer between comments', '@layer/* a */pg-source-guard/* b */{.a{color:red}}', 'layer'],
    ['an escaped layer name', '@layer pg-source-gu\\61rd{.a{color:red}}', 'escape'],
  ])('refuses %s', (_name, source, reason) => {
    const error = refusal(source);
    expect(error.code).toBe('invalid_request');
    expect(error.details.css).toEqual([reason]);
  });

  it('gives a refusal of what will be served a detail', () => {
    expect(refusal('a::after{content:"@import"}').details).toEqual({ css: ['import'], detail: ['@import'] });
  });

  it('keeps a design\'s own layers, and the guard\'s name where it names no layer', () => {
    const source = '@layer base,theme.pg-source;@layer pg-source-guards{.pg-source-guard{color:red}}a::after{content:"pg-source-guard"}';
    expect(checkDesignCss(source, assets).css).toContain('@layer pg-source-guards');
  });

  it('names the line a problem is on', () => {
    expect(refusal('.a{color:red}\n.b{color:blue}\n@import "x.css";').details.line).toEqual(['3']);
  });

  // Every error costs the parser work that grows with the file, on the one thread every request waits for.
  it('refuses a stylesheet of errors up to the size limit at the first one, in under a second', () => {
    const valid = '.a{color:red}\n', broken = 'a{b c}\n';
    const source = valid + broken.repeat(Math.floor((200 * 1024 - valid.length) / broken.length));
    expect(source.length).toBeGreaterThan(200 * 1024 - broken.length);
    const started = performance.now();
    expect(refusal(source).details).toEqual({ css: ['parse'], line: ['2'] });
    expect(performance.now() - started).toBeLessThan(1000);
  }, 120_000);

  // Accepted stylesheets that would take seconds if a check read one part again for every other.
  it.each([
    ['a long at-rule name before thousands of addresses', () => {
      const head = `@${'n'.repeat(100 * 1024)} `;
      return head + 'url(a) '.repeat(Math.floor((200 * 1024 - head.length - 1) / 7)) + ';';
    }],
    ['thousands of values inside a thousand nested image functions', () => {
      const head = '.hero{background:' + 'image-set('.repeat(1000), tail = ')'.repeat(1000) + '}';
      return head + '1 '.repeat(Math.floor((200 * 1024 - head.length - tail.length) / 2)) + tail;
    }],
  ])('checks %s without holding the thread', (_name, stylesheet) => {
    const source = stylesheet();
    expect(source.length).toBeGreaterThan(200 * 1024 - 10);
    const started = performance.now();
    checkDesignCss(source, new Map([['a', '0123456789abcdef0123456789abcdef.jpg']]));
    expect(performance.now() - started).toBeLessThan(1500);
  }, 120_000);

  // The depth at which a stage runs out of stack depends on the stack's size, so a range of them is tried.
  it.each([
    [':not()', (depth: number) => ':not('.repeat(depth) + 'a' + ')'.repeat(depth) + '{color:red}'],
    ['@media', (depth: number) => '@media screen{'.repeat(depth) + 'a{color:red}' + '}'.repeat(depth)],
    ['image-set()', (depth: number) => 'a{background:' + 'image-set('.repeat(depth) + '1' + ')'.repeat(depth) + '}'],
    ['parentheses', (depth: number) => 'a{width:' + '('.repeat(depth) + '1' + ')'.repeat(depth) + '}'],
  ])('accepts %s nested in itself, or refuses it as unparsable, at any depth', (_form, stylesheet) => {
    const depths = [...Array.from({ length: 60 }, (_, at) => (at + 1) * 100), 8000, 10_000, 13_000];
    const outcomes = new Set<string>();
    for (const depth of depths) {
      try {
        checkDesignCss(stylesheet(depth), assets);
        outcomes.add('accepted');
      } catch (error) {
        expect((error as { details?: { css: string[] } }).details?.css, `depth ${depth}: ${String(error)}`).toEqual(['parse']);
        outcomes.add('refused');
      }
    }
    expect([...outcomes].sort()).toEqual(['accepted', 'refused']);
    expect(checkDesignCss('a{color:red}', assets).css).toBe('a{color:red}');
  }, 120_000);

  it('refuses a stylesheet over 200 KB, counting bytes, not characters', () => {
    expect(checkDesignCss('.a{content:"' + 'x'.repeat(200 * 1024 - 20) + '"}', assets).css.length).toBeGreaterThan(200_000);
    expect(refusal('.a{content:"' + 'é'.repeat(110 * 1024) + '"}').details.css).toEqual(['too_large']);
  });
});
