// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { checkDesignCss, designBaseCss, designGuardCss } from './design.css.js';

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
});

describe('a design stylesheet', () => {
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
  ])('refuses %s', (_name, source, reason) => {
    const error = refusal(source);
    expect(error.code).toBe('invalid_request');
    expect(error.details.css).toEqual([reason]);
  });

  it('gives a refusal of what will be served a detail', () => {
    expect(refusal('a::after{content:"@import"}').details).toEqual({ css: ['import'], detail: ['@import'] });
  });

  it('names the line a problem is on', () => {
    expect(refusal('.a{color:red}\n.b{color:blue}\n@import "x.css";').details.line).toEqual(['3']);
  });

  it('refuses a stylesheet over 200 KB, counting bytes, not characters', () => {
    expect(checkDesignCss('.a{content:"' + 'x'.repeat(200 * 1024 - 20) + '"}', assets).css.length).toBeGreaterThan(200_000);
    expect(refusal('.a{content:"' + 'é'.repeat(110 * 1024) + '"}').details.css).toEqual(['too_large']);
  });
});
