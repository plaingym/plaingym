// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { compilePart, renderPart, type PartCheck, type PartValues } from './partials.js';

const assets = new Set(['hero.webp', 'logo.png']);
const upload = (kind: PartCheck['kind'] = 'partial'): PartCheck => ({ kind, strict: true, assets });
const stored = (kind: PartCheck['kind'] = 'partial'): PartCheck => ({ kind, strict: false });
/** What a refused upload names: its reason, line and detail. */
function refusal(html: string, check = upload()) {
  try { compilePart(html, check); }
  catch (error) {
    const { code, details } = error as { code: string; details: { html: string[]; line?: string[]; detail?: string[] } };
    expect(code).toBe('invalid_request');
    return { reason: details.html[0], line: details.line?.[0], detail: details.detail?.[0] };
  }
  throw new Error('Expected a refusal: ' + html);
}
const values: PartValues = {
  text: (name) => new Map([['gym.name', 'North <Gym> & "Co"'], ['gym.phone', '+1 604 555 0100'], ['gym.tagline', null]]).get(name),
  url: (name) => new Map([['links.join', '/join'], ['links.trial', '/trial'], ['links.privates', null], ['gym.logo', '/public/pages/logo/abc']]).get(name),
  block: (name) => `<div class="pg-block pg-block-${name}">${name} block</div>`,
  asset: (name) => name === 'hero.webp' ? '/website/assets/0123456789abcdef0123456789abcdef.webp' : null,
};
const render = (html: string, check = upload()) => renderPart(compilePart(html, check), values);

describe('a gym\'s HTML part', () => {
  it('rebuilds allowed markup from the parsed tree, escaping every text and attribute value again', () => {
    const html = '<!-- a note --><div class="brand" id="top"><h2 title="Hi &amp; welcome">Train &lt;here&gt;</h2>\n'
      + '<p>Read <a href="https://example.org/a?b=1&amp;c=2#d" target="_blank" rel="opener">more</a> or <a href="/schedule">see times</a> '
      + 'and <a href="#visit">visit</a>.</p><img src="hero.webp" alt="The mats" width="800" height="600" loading="lazy"><br>'
      + '<ul><li value="2">One</li></ul><table><tr><th scope="col" colspan="2">A</th></tr></table><details open><summary>More</summary>Text</details></div>';
    expect(render(html)).toBe('<div class="brand" id="top"><h2 title="Hi &amp; welcome">Train &lt;here&gt;</h2>\n'
      + '<p>Read <a href="https://example.org/a?b=1&amp;c=2#d" target="_blank" rel="noopener noreferrer">more</a> or <a href="/schedule">see times</a> '
      + 'and <a href="#visit">visit</a>.</p><img src="/website/assets/0123456789abcdef0123456789abcdef.webp" alt="The mats" width="800" height="600" loading="lazy"><br>'
      + '<ul><li value="2">One</li></ul><table><tr><th scope="col" colspan="2">A</th></tr></table><details open=""><summary>More</summary>Text</details></div>');
  });

  it('repeats a list\'s type where a stylesheet can tell its case apart, and takes no such attribute from the gym', () => {
    expect(render('<ol type="a"><li>x</li></ol><ol type="I" start="4"></ol><ol></ol>'))
      .toBe('<ol type="a" data-list="a"><li>x</li></ol><ol type="I" data-list="I" start="4"></ol><ol></ol>');
    expect(refusal('<ol data-list="a"></ol>')).toMatchObject({ reason: 'attribute', detail: 'data-list' });
  });

  it('fills text placeholders escaped, addresses the app made, and blocks with the app\'s markup', () => {
    const page = render('<section><h1>{{gym.name}}</h1><p>Call {{ gym.phone }}{{gym.tagline}}</p><a href="{{links.join}}">Join</a>'
      + '<a href=" {{links.privates}} ">Privates</a><img src="{{gym.logo}}" alt="{{gym.name}} logo">{{schedule}}<div>{{plans}}</div>{{actions}}</section>', upload('page'));
    expect(page).toBe('<section><h1>North &lt;Gym&gt; &amp; &quot;Co&quot;</h1><p>Call +1 604 555 0100</p><a href="/join">Join</a>'
      + '<a>Privates</a><img src="/public/pages/logo/abc" alt="North &lt;Gym&gt; &amp; &quot;Co&quot; logo">'
      + '<div class="pg-block pg-block-schedule">schedule block</div><div><div class="pg-block pg-block-plans">plans block</div></div>'
      + '<div class="pg-block pg-block-actions">actions block</div></section>');
    expect(compilePart('<div>{{coaches}}{{programs}}{{actions}}</div>', upload('page')).blocks).toEqual(['coaches', 'programs', 'actions']);
  });

  it.each(['<ul><li>{{schedule}}</li></ul>', '<ol><li><div>{{plans}}</div></li></ol>', '<dl><dt>Where</dt><dd>{{actions}}</dd></dl>',
    '<table><tbody><tr><td>{{coaches}}</td><th>{{programs}}</th></tr></tbody></table>'])('allows a block in a list item or table cell: %s', (html) => {
    expect(compilePart(html, upload('page')).blocks.length).toBeGreaterThan(0);
  });

  it('keeps entity-encoded markup as text', () => {
    expect(render('<p>&lt;script&gt;alert(1)&lt;/script&gt; &#123;&#123;nothing}}</p>', stored())).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt; </p>');
    expect(render('<p title="&quot;&gt;&lt;script&gt;x">a</p>')).toBe('<p title="&quot;&gt;&lt;script&gt;x">a</p>');
  });

  it.each([
    ['partial', 16 * 1024], ['page', 32 * 1024],
  ] as const)('refuses a %s over %i bytes', (kind, limit) => {
    expect(refusal('<p>' + 'é'.repeat(limit / 2) + '</p>', upload(kind)).reason).toBe('too_large');
    expect(() => compilePart('<p>' + 'a'.repeat(limit - 10) + '</p>', upload(kind))).not.toThrow();
  });

  it.each([
    ['<html><body>x</body></html>', 'document'], ['<head></head>', 'document'], ['<body>x</body>', 'document'], ['<title>x</title>', 'document'],
    ['<meta http-equiv="refresh" content="0;url=https://example.org">', 'document'], ['<link rel="stylesheet" href="/x.css">', 'document'],
    ['<base href="https://example.org/">', 'document'], ['<header>x</header>', 'document'], ['<footer>x</footer>', 'document'], ['<main>x</main>', 'document'],
    ['<!doctype html><p>x</p>', 'document'], ['<?xml version="1.0"?><p>x</p>', 'document'],
    ['<script>alert(1)</script>', 'script'], ['<SCRIPT SRC="https://example.org/x.js"></SCRIPT>', 'script'], ['<p><script >alert(1)</script ></p>', 'script'],
    ['<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>', 'script'],
    // `--!>` ends a comment, as browsers read it.
    ['<p>x</p><!-- a --!><script>alert(1)</script>', 'script'],
    ['<style>body{display:none}</style>', 'style'], ['<p style="color:red">x</p>', 'style'], ['<p STYLE="color:red">x</p>', 'style'],
    ['<p onclick="alert(1)">x</p>', 'handler'], ['<img src="hero.webp" onerror="alert(1)">', 'handler'], ['<div ONMOUSEOVER="x()">x</div>', 'handler'],
    ['<a/onclick="x()">x</a>', 'handler'], ['<details open ontoggle="x()">x</details>', 'handler'],
    ['<form action="/join"><p>x</p></form>', 'form'], ['<input name="q">', 'form'], ['<button>Go</button>', 'form'], ['<select><option>a</option></select>', 'form'],
    ['<textarea>x</textarea>', 'form'], ['<label>x</label>', 'form'], ['<fieldset>x</fieldset>', 'form'], ['<datalist></datalist>', 'form'], ['<output>x</output>', 'form'],
    ['<iframe src="https://example.org"></iframe>', 'embed'], ['<object data="x.swf"></object>', 'embed'], ['<embed src="x.swf">', 'embed'],
    ['<frameset><frame src="x"></frameset>', 'embed'], ['<applet code="x"></applet>', 'embed'], ['<portal src="https://example.org"></portal>', 'embed'],
    ['<video src="https://example.org/v.mp4"></video>', 'embed'], ['<audio src="x.mp3"></audio>', 'embed'],
    ['<svg><script>alert(1)</script></svg>', 'element'], ['<svg onload="x()"></svg>', 'element'], ['<math><mi>x</mi></math>', 'element'],
    ['<template><script>x</script></template>', 'element'], ['<canvas></canvas>', 'element'], ['<xmp><script>x</script></xmp>', 'element'],
    ['<plaintext>x', 'element'], ['<my-widget>x</my-widget>', 'element'], ['<picture><img src="hero.webp"></picture>', 'element'],
    ['<marquee>x</marquee>', 'element'], ['<dialog open>x</dialog>', 'element'], ['<map name="m"></map>', 'element'],
  ])('refuses %s', (html, reason) => {
    expect(refusal(html).reason).toBe(reason);
  });

  it.each([
    ['<p data-x="1">x</p>', 'data-x'], ['<img src="hero.webp" srcset="hero.webp 2x">', 'srcset'], ['<a href="/join" formaction="/x">x</a>', 'formaction'],
    ['<a xlink:href="javascript:alert(1)">x</a>', 'xlink:href'], ['<td background="x.png">x</td>', 'background'], ['<a href="/join" ping="/x">x</a>', 'ping'],
    ['<a href="/join" target="_self">x</a>', 'target'], ['<img src="hero.webp" width="100%">', 'width'], ['<a href="/join" download>x</a>', 'download'],
    ['<p dir="sideways">x</p>', 'dir'], ['<ol type="disc"><li>x</li></ol>', 'type'], ['<p constructor="x">x</p>', 'constructor'], ['<q cite="https://example.org">x</q>', 'cite'],
  ])('refuses the attribute in %s', (html, detail) => {
    expect(refusal(html)).toMatchObject({ reason: 'attribute', detail });
  });

  it.each([
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', '&#106;avascript:alert(1)', '&#106avascript:alert(1)', '&#x6A;avascript:alert(1)', 'java&#9;script:alert(1)', 'java\nscript:alert(1)',
    ' javascript:alert(1)', 'vbscript:msgbox(1)', 'data:text/html;base64,PHNjcmlwdD4=', 'http://example.org/', 'HTTP://example.org/', 'mailto:hi@example.org',
    'tel:+16045550100', 'ftp://example.org/', 'file:///etc/passwd', '//example.org/x', '/\\example.org/x', '\\\\example.org\\x', 'page.html', './page.html',
    '../join', 'https:example.org', 'https://user:secret@example.org/', 'https://', 'https://exa mple.org/', '#a#b', 'blob:https://example.org/x', '{{links.nowhere}}x',
    '/..//example.org/x', '/.//example.org/x', '/%2e%2e//example.org/x', '/a/../..//example.org/x',
  ])('refuses the link address %s', (address) => {
    expect(refusal(`<a href="${address}">x</a>`).reason).toBe('url');
  });

  it.each([
    'https://example.org/x.png', 'http://example.org/x.png', 'data:image/png;base64,iVBORw0KGgo=', 'javascript:alert(1)', '/api/website/design', '/join',
    '//example.org/x.png', '/website/../api/x', '/website/%2e%2e/api/x', 'images/hero.webp', 'missing.png', '#x', 'hero.gif',
  ])('refuses the image address %s', (address) => {
    expect(refusal(`<img src="${address}" alt="">`).reason).toBe('image');
  });

  it('allows the app\'s image paths and the design\'s own files', () => {
    expect(render('<img src="/website/photos/0198c7a0-0000-7000-8000-000000000001" alt=""><img src="/public/pages/logo/abc123" alt=""><img src="logo.png" alt="">'))
      .toBe('<img src="/website/photos/0198c7a0-0000-7000-8000-000000000001" alt=""><img src="/public/pages/logo/abc123" alt=""><img alt="">');
  });

  it.each([
    ['<p>{{gym.secret}}</p>', 'gym.secret'], ['<p>{{constructor}}</p>', 'constructor'], ['<p>{{__proto__}}</p>', '__proto__'], ['<p>{{ }}</p>', ''],
    ['<img src="hero.webp" alt="{{links}}">', 'links'], ['<a href="{{links.nowhere}}">x</a>', 'links.nowhere'],
  ])('refuses the unknown placeholder in %s on upload', (html, detail) => {
    const refused = refusal(html);
    expect(refused.reason).toBe('placeholder');
    if (detail) expect(refused.detail).toBe(detail);
  });

  it.each([
    ['<div>{{schedule}}</div>', 'partial'], ['<div>{{plans}}</div>', 'partial'], ['<p>{{actions}}</p>', 'page'], ['<h2>{{programs}}</h2>', 'page'],
    ['<a href="/x">{{coaches}}</a>', 'page'], ['<p>{{links.join}}</p>', 'partial'], ['<a href="{{gym.name}}">x</a>', 'partial'],
    ['<p class="{{gym.name}}">x</p>', 'partial'], ['<img src="{{links.join}}" alt="">', 'partial'], ['<a href="{{gym.logo}}">x</a>', 'partial'],
    ['<img src="hero.webp" alt="{{actions}}">', 'partial'], ['<a href="/plans"><div>{{actions}}</div></a>', 'partial'],
    ['<h2><div>{{schedule}}</div></h2>', 'page'], ['<p><span><div>{{plans}}</div></span></p>', 'page'],
    ['<ul>{{actions}}</ul>', 'partial'], ['<a href="/x"><ul><li>{{actions}}</li></ul></a>', 'partial'],
  ] as const)('refuses the misplaced placeholder in %s on upload (%s)', (html, kind) => {
    expect(refusal(html, upload(kind)).reason).toBe('placeholder_place');
  });

  it('renders nothing for an unknown or misplaced placeholder in a stored part, never its text', () => {
    expect(render('<p>a{{gym.secret}}b<span class="x{{gym.name}}">c</span></p><div>{{schedule}}</div><a href="{{gym.name}}">d</a>', stored()))
      .toBe('<p>ab<span class="x">c</span></p><div></div><a>d</a>');
    expect(render('<img src="gone.png" alt="">', stored())).toBe('<img alt="">');
  });

  it('refuses nesting over 100 elements deep', () => {
    expect(refusal('<div>'.repeat(102) + 'x' + '</div>'.repeat(102))).toMatchObject({ reason: 'depth' });
    expect(() => compilePart('<div>'.repeat(100) + 'x' + '</div>'.repeat(100), upload())).not.toThrow();
  });

  it('names the line of a refused construct', () => {
    expect(refusal('<p>one</p>\n<p>two</p>\n<p onclick="x()">three</p>')).toEqual({ reason: 'handler', line: '3', detail: 'onclick' });
  });

  it.each([
    ['an element', '<form>', 'form'], ['an attribute', '<p data-x="1">x</p>', 'attribute'], ['an attribute on its own line', '<p\n\nonclick="x()">x</p>', 'handler'],
    ['a link', '<a href="http://example.org/">x</a>', 'url'], ['an image', '<img src="gone.png">', 'image'], ['an unknown placeholder', '<p>{{nope}}</p>', 'placeholder'],
    ['a misplaced placeholder', '<p>{{links.join}}</p>', 'placeholder_place'], ['a placeholder in an attribute', '<p title="{{nope}}">x</p>', 'placeholder'],
    ['a declaration', '<!doctype html>', 'document'],
  ])('names the first, a middle and the last line of a page for %s', (_what, html, reason) => {
    for (const [before, after, line] of [['', '\n<br>\n<br>', '1'], ['<br>\n<br>\r\n<!-- a\nb -->', '\n<br>', '4'], ['\n\n<br>\n\n', '', '5'], ['<br>\n'.repeat(499), '', '500']] as const)
      expect(refusal(before + html + after)).toMatchObject({ reason, line });
  });

  it('names the line a text starts on when a placeholder further down in it is refused', () => {
    expect(refusal('<p>one</p>\n<p>\ntwo\n{{nope}}</p>')).toEqual({ reason: 'placeholder', line: '2', detail: 'nope' });
    expect(refusal('one\ntwo {{nope}}')).toEqual({ reason: 'placeholder', line: '1', detail: 'nope' });
  });

  it.each([
    ['line breaks', '<br>\n'], ['short elements', '\n<i></i>'], ['prose', '<p>Come as you are and train with us.</p>\n'], ['comments', '<!-- x -->\n'],
  ])('reads a page of %s a set number of times, however long it is', (_what, unit) => {
    // Counts the characters the check copies or splits, which doubles with the page when each part of it is read a set
    // number of times, and grows fourfold when a step reads the page again from its start.
    const work = (bytes: number, check: PartCheck) => {
      let characters = 0;
      const slice = String.prototype.slice, split = String.prototype.split as (this: string, ...args: unknown[]) => string[];
      const sliced = vi.spyOn(String.prototype, 'slice').mockImplementation(function (this: string, ...args) {
        const part = slice.apply(this, args); characters += part.length; return part;
      });
      const divided = vi.spyOn(String.prototype, 'split').mockImplementation(function (this: string, ...args: unknown[]) {
        characters += this.length; return split.apply(this, args);
      });
      try { compilePart(unit.repeat(Math.floor(bytes / unit.length)), check); } finally { sliced.mockRestore(); divided.mockRestore(); }
      return characters;
    };
    for (const check of [upload('page'), stored('page')]) {
      const half = work(16 * 1024, check), full = work(32 * 1024, check);
      expect(full).toBeLessThan(half * 2.5);
      expect(full).toBeLessThan(32 * 1024 * 10);
    }
  });

  it('never lets markup out of a text or attribute value', () => {
    for (const html of ['<p>{{gym.name}}</p>', '<p title="{{gym.name}}">x</p>', '<a href="/x" title="</a><script>">y</a>', '<p>a</p><!--<script>x</script>-->',
      '<p><!--></p><script>x</script>--></p>', '<p>x<!-- --!><script>y</script></p>'])
      try { expect(render(html, stored()).toLowerCase()).not.toContain('<script'); }
      catch (error) { expect((error as { code?: string }).code).toBe('invalid_request'); }
  });
});
