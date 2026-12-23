// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { designWarnings, htmlNames } from './design.warnings.js';

const contrasts = (css: string) => designWarnings(css).flatMap((warning) => warning.kind === 'contrast' ? [[warning.selector, warning.ratio, warning.minimum]] : []);

describe('selector warnings', () => {
  it('says nothing about hooks, elements, attributes, pseudo-classes and the main landmark', () => {
    expect(designWarnings(`body, h1 > a:hover::after, [aria-current="page"], #main, .pg-hero .pg-title, .pg-card:not(.pg-empty) {margin:0}
      @media (min-width: 640px) { .pg-nav-link + li { margin:0 } }
      @keyframes rise { from { opacity: 0 } 50% { opacity: .5 } to { opacity: 1 } }
      @font-face { font-family: Club; src: url(club.woff2) }`)).toEqual([]);
  });

  it('names each class or ID no page promises once, with the line it is first on', () => {
    expect(designWarnings('.pg-hero{margin:0}\n.hero, .pg-title .big{margin:0}\n@media print{#prices{margin:0}}\n.hero:hover{margin:0}\na:not(.pg-heroes){margin:0}')).toEqual([
      { kind: 'selector', name: '.hero', line: 2 }, { kind: 'selector', name: '.big', line: 2 },
      { kind: 'selector', name: '#prices', line: 3 }, { kind: 'selector', name: '.pg-heroes', line: 5 },
    ]);
  });

  it('says nothing about a class or ID the design\'s own HTML uses', () => {
    const own = htmlNames(['<div class="club-banner  wide\tdark"><p id="motto">{{gym.tagline}}</p></div>',
      '<section><h2 class="Kids">Kids</h2><ul><li id="ages">4 to 12</li></ul></section>']);
    expect([...own.classes].sort()).toEqual(['Kids', 'club-banner', 'dark', 'wide']);
    expect([...own.ids].sort()).toEqual(['ages', 'motto']);
    expect(designWarnings('.club-banner .wide{margin:0}\n#motto, #ages, .Kids{margin:0}\n.kids, .other, #prices{margin:0}', own)).toEqual([
      { kind: 'selector', name: '.kids', line: 3 }, { kind: 'selector', name: '.other', line: 3 }, { kind: 'selector', name: '#prices', line: 3 },
    ]);
  });
});

describe('contrast warnings', () => {
  it('warns about a rule whose own colors are under WCAG AA, however they are written', () => {
    expect(contrasts('body{color:#999;background:#fff}')).toEqual([['body', 2.8, 4.5]]);
    expect(contrasts('a{color:white;background-color:yellow}')).toEqual([['a', 1, 4.5]]);
    expect(contrasts('a{color:rgb(150, 150, 150);background:rgb(255 255 255)}')).toEqual([['a', 2.9, 4.5]]);
    expect(contrasts('a{color:hsl(0, 0%, 60%);background:#FFFFFFff !important}')).toEqual([['a', 2.8, 4.5]]);
    expect(contrasts(':root{--ink:#888;--paper:var(--white);--white:#fff} .pg-tagline{color:var(--ink);background:var(--paper)}'))
      .toEqual([['.pg-tagline', 3.5, 4.5]]);
  });

  it('asks less of large text', () => {
    expect(contrasts('h1{color:#888;background:#fff;font-size:2rem}')).toEqual([]);
    expect(contrasts('h1{color:#888;background:#fff;font-size:19px;font-weight:700}')).toEqual([]);
    expect(contrasts('h1{color:#888;background:#fff;font-size:19px}')).toEqual([['h1', 3.5, 4.5]]);
    expect(contrasts('h1{color:#aaa;background:#fff;font-size:24px}')).toEqual([['h1', 2.3, 3]]);
    expect(contrasts('h1{color:#888;background:#fff;font-size:18pt}')).toEqual([]);
    expect(contrasts('h1{color:#888;background:#fff;font-size:x-large}')).toEqual([]);
    expect(contrasts('h1{color:#888;background:#fff;font-size:large}')).toEqual([['h1', 3.5, 4.5]]);
  });

  it('follows the declaration that wins in the rule', () => {
    expect(contrasts('a{color:#999;color:#000;background:#fff}')).toEqual([]);
    expect(contrasts('a{color:#999 !important;color:#000;background:#fff}')).toHaveLength(1);
    expect(contrasts('a{color:#999;background-color:#fff;background-image:none}')).toHaveLength(1);
  });

  it('says nothing where it cannot tell', () => {
    for (const css of ['body{color:#999}', 'body{background:#fff}', 'a{color:#999;background:url(a.png) #fff}',
      'a{color:#999;background:linear-gradient(#fff,#eee)}', 'a{color:#999;background:url(a.png);background-color:#fff}',
      'a{color:#999;background-color:#fff;background-image:linear-gradient(#000,#111)}','a{color:rgba(0,0,0,.4);background:#000}', 'a{color:#0006;background:#000}',
      'a{color:var(--color-primary);background:#fff}', 'a{color:var(--color-primary, #999);background:#fff}',
      '.pg-title{color:#999}.pg-title{background:#fff}', '@media print{:root{--ink:#999}} a{color:var(--ink);background:#fff}',
      ':root{--a:var(--a)} a{color:var(--a);background:#fff}']) expect(contrasts(css), css).toEqual([]);
  });

  // Every rule that names a variable reads its value, so a long one would be read thousands of times.
  it('follows no :root variable too long to be a color, so many rules naming one cost nothing', () => {
    expect(contrasts(`:root{--ink:#888}:root{--ink:rgb(${'0 '.repeat(200)})} a{color:var(--ink);background:#fff}`)).toEqual([]);
    const variable = `:root{--c:rgb(${'0 '.repeat(50 * 1024)})}`, rule = 'a{color:var(--c);background:var(--c)}';
    const css = variable + rule.repeat(Math.floor((200 * 1024 - variable.length) / rule.length));
    const started = performance.now();
    expect(contrasts(css)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  }, 180_000);
});
