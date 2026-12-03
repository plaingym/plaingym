// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { DisplayDocument } from '@plaingym/shared/contracts';
import { displayLayout } from './hub.page.js';

/** A text document's paragraphs: blocks between empty lines, each keeping its own line breaks. */
export function paragraphs(body: string): string[] {
  return body.split(/\r?\n[ \t]*\r?\n/).map((part) => part.trim()).filter(Boolean);
}
const pdfDetail = (t: Translator, pages: number) => pages === 1 ? t('displays/documents:detailPdfOne') : t('displays/documents:detailPdf', { pages: String(pages) });
/** The line under a document's hub tile and settings row. */
export function documentDetail(document: Pick<DisplayDocument, 'kind' | 'file'>, t: Translator): string {
  if (document.kind === 'pdf') return pdfDetail(t, document.file?.pages ?? 1);
  return t(document.kind === 'image' ? 'displays/documents:detailImage' : 'displays/documents:detailText');
}

/**
 * One document on the display: text large with its paragraphs (always as text, never markup), an image filling the
 * screen, or for a PDF a link that opens the file in the screen's browser. `t` carries the `displays/link` and
 * `displays/documents` messages.
 */
export function documentPage(input: { gymName: string; document: DisplayDocument; hubHref: string; fileHref: string; t: Translator; locale?: string }) {
  const { document, t } = input;
  const back = h('p', null, h('a', { href: input.hubHref, class: 'inline-flex min-h-11 items-center text-lg underline sm:text-xl' }, t('displays/documents:back')));
  const body = document.kind === 'text'
    ? h('article', { class: 'space-y-6 rounded-xl border border-border bg-card p-6 text-card-foreground sm:p-10' },
      ...paragraphs(document.body).map((paragraph) => h('p', { class: 'whitespace-pre-line break-words text-2xl leading-relaxed sm:text-4xl' }, paragraph)))
    : document.kind === 'image'
      ? h('img', { src: input.fileHref, alt: document.title, class: 'block h-auto max-h-[85vh] w-full rounded-xl object-contain' })
      : h('section', { class: 'space-y-4 rounded-xl border border-border bg-card p-6 text-card-foreground sm:p-10' },
        h('p', { class: 'text-xl sm:text-3xl' }, document.file?.pages === 1 ? t('displays/documents:pdfPageOne')
          : t('displays/documents:pdfPage', { pages: String(document.file?.pages ?? 1) })),
        h('a', { href: input.fileHref, class: 'inline-flex min-h-11 items-center rounded-md border border-border px-4 text-xl font-semibold underline sm:text-3xl' },
          t('displays/documents:openPdf')));
  return displayLayout({ gymName: input.gymName, title: document.title, t, content: h('div', { class: 'space-y-6' }, body, back),
    ...(input.locale ? { locale: input.locale } : {}) });
}
