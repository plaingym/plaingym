// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import {
  maxWebsitePageBytes, maxWebsitePages, maxWebsitePartialBytes, websitePageSlugSchema, websitePageTitleSchema, websitePartialNames,
  type WebsiteDesign, type WebsitePartialName,
} from '@plaingym/shared/contracts';
import { formatCount } from '../../lib/count.js';
import { t } from '../../lib/i18n.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';

const text = (key: string, values?: Record<string, string>) => t('website/design:' + key, values);
const kilobytes = (bytes: number) => text('kilobytes', { size: formatCount(Math.max(1, Math.ceil(bytes / 1024))) });
const htmlFiles = '.html,.htm,text/html';
/** A design page's public address on the website. */
const pagePath = (slug: string) => '/p/' + slug;
const linkButton = 'inline-flex min-h-11 items-center justify-center rounded-md border border-border px-4 font-medium underline-offset-4 hover:bg-muted';

export interface DesignHtmlProps {
  readonly draft: WebsiteDesign | null;
  /** The draft, or the published design a change starts a draft from. */
  readonly current: WebsiteDesign | null;
  readonly busy: boolean;
  /** Sends a change to the design API at the path below `/api/website/design`; answers whether it was saved. */
  readonly change: (path: string, method: string, body: unknown, done: string) => Promise<boolean>;
  /** Shows a message for a change the panel refuses before sending it. */
  readonly refuse: (message: string) => void;
}

/** A file's text, or null (with a message) when it is over `limit` bytes. */
async function htmlOf(file: File, limit: number, refuse: (message: string) => void) {
  if (file.size > limit) { refuse(text('html.too_large')); return null; }
  return file.text();
}

/** One extra page: its title, address and size, and its title, HTML, preview and removal. */
function PageRow({ page, first, last, draft, busy, change, refuse }:
  { page: WebsiteDesign['pages'][number]; first: boolean; last: boolean } & Omit<DesignHtmlProps, 'current'>) {
  const revision = draft?.revision ?? null, [title, setTitle] = useState(page.title);
  const renamed = websitePageTitleSchema.safeParse(title).success && title.trim() !== page.title;
  async function replace(file: File | undefined) {
    const html = file ? await htmlOf(file, maxWebsitePageBytes, refuse) : null;
    if (html !== null) await change('/pages', 'PUT', { revision, slug: page.slug, title: page.title, html }, 'pageSaved');
  }
  return <li className="grid min-w-0 gap-3 rounded-md border border-border p-3">
    <span className="min-w-0"><span className="font-medium">{page.title}</span> <code className="break-all">{pagePath(page.slug)}</code>{' '}
      <span className="text-sm text-muted-foreground">{kilobytes(page.bytes)}</span></span>
    <form className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-end"
      onSubmit={(event) => { event.preventDefault(); void change('/pages', 'PUT', { revision, slug: page.slug, title: title.trim() }, 'pageSaved'); }}>
      <Label className="grid min-w-0 flex-1 gap-2">{text('pageTitleLabel')}
        <Input value={title} maxLength={40} disabled={busy} onChange={(event) => setTitle(event.currentTarget.value)}/></Label>
      <Button type="submit" variant="outline" disabled={busy || !renamed}>{text('saveTitle')}</Button>
    </form>
    <Label className="grid min-w-0 gap-2">{text('replaceHtml')}
      <Input type="file" accept={htmlFiles} className="py-2" disabled={busy}
        onChange={(event) => { const input = event.currentTarget; void replace(input.files?.[0]).finally(() => { input.value = ''; }); }}/></Label>
    <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
      <Button type="button" variant="outline" disabled={busy || first}
        aria-label={text('movePageUpNamed', { title: page.title })}
        onClick={() => void change('/pages/move', 'POST', { revision, slug: page.slug, direction: 'up' }, 'pageMoved')}>{text('movePageUp')}</Button>
      <Button type="button" variant="outline" disabled={busy || last} aria-label={text('movePageDownNamed', { title: page.title })}
        onClick={() => void change('/pages/move', 'POST', { revision, slug: page.slug, direction: 'down' }, 'pageMoved')}>{text('movePageDown')}</Button>
    </div>
    {draft && <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
      <a href={'/api/website/design/preview?p=' + encodeURIComponent(page.slug)} target="_blank" rel="noreferrer" className={linkButton}
        aria-label={text('previewPageNamed', { title: page.title })}>{text('previewPage')}</a>
      <Button type="button" variant="outline" disabled={busy} aria-label={text('removePageNamed', { title: page.title })}
        onClick={() => void change('/pages', 'DELETE', { revision, place: page.place, slug: page.slug }, 'pageRemoved')}>
        {text('removePage')}</Button>
    </div>}
  </li>;
}

/** A stored page this release can't read (saved by a newer version): it counts toward the limit, so it can only be removed. */
function UnreadablePageRow({ page: { place, slug }, draft, busy, change }: { page: NonNullable<WebsiteDesign['unreadablePages']>[number] }
  & Pick<DesignHtmlProps, 'draft' | 'busy' | 'change'>) {
  // A page saved without an address is named by its place in the list.
  const name = slug ?? text('pageNoAddress', { number: String(place + 1) });
  return <li className="grid min-w-0 gap-3 rounded-md border border-border p-3">
    <span className="min-w-0">{slug ? <code className="break-all">{slug}</code> : <span className="font-medium">{name}</span>}{' '}
      <span className="text-sm text-muted-foreground">{text('pageUnreadable')}</span></span>
    {draft ? <div><Button type="button" variant="outline" disabled={busy} aria-label={text('removePageNamed', { title: name })}
      onClick={() => void change('/pages', 'DELETE', { revision: draft.revision, place, slug }, 'pageRemoved')}>{text('removePage')}</Button></div>
      : <p className="text-sm text-muted-foreground">{text('pageUnreadableNoDraft')}</p>}
  </li>;
}

/**
 * The design's own HTML: the header, footer and home banner partials, and its extra pages. Each change goes into the
 * draft (starting one from the published design), and the server checks the HTML before it stores anything.
 */
export function DesignHtml({ draft, current, busy, change, refuse }: DesignHtmlProps) {
  const revision = draft?.revision ?? null, pages = current?.pages ?? [], unreadable = current?.unreadablePages ?? [];
  const full = pages.length + unreadable.length >= maxWebsitePages;
  const [title, setTitle] = useState(''), [slug, setSlug] = useState(''), [file, setFile] = useState<File | null>(null), [form, setForm] = useState(0);
  async function uploadPartial(name: WebsitePartialName, chosen: File | undefined) {
    const html = chosen ? await htmlOf(chosen, maxWebsitePartialBytes, refuse) : null;
    if (html !== null) await change('/partials', 'PUT', { revision, name, html }, 'partialSaved');
  }
  async function addPage() {
    if (!websitePageTitleSchema.safeParse(title).success || !websitePageSlugSchema.safeParse(slug).success) return refuse(text('pageInvalid'));
    if (pages.some((page) => page.slug === slug)) return refuse(text('pageExists'));
    if (!file) return refuse(text('page.html'));
    const html = await htmlOf(file, maxWebsitePageBytes, refuse);
    if (html === null || !await change('/pages', 'PUT', { revision, slug, title: title.trim(), html }, 'pageSaved')) return;
    setTitle(''); setSlug(''); setFile(null); setForm((value) => value + 1);
  }
  return <>
    <div className="grid min-w-0 gap-3">
      <h4 className="text-sm font-medium">{text('partialsTitle')}</h4>
      <p className="text-sm text-muted-foreground">{text('partialsHelp')}</p>
      <ul className="grid gap-2">
        {websitePartialNames.map((name) => {
          const saved = current?.partials.find((partial) => partial.name === name);
          return <li key={name} className="grid min-w-0 gap-2 rounded-md border border-border p-3">
            <span className="min-w-0"><span className="font-medium">{text('partial.' + name)}</span>{' '}
              <span className="text-sm text-muted-foreground">{saved ? kilobytes(saved.bytes) : text('partialDefault')}</span></span>
            <Label className="grid min-w-0 gap-2">{text(saved ? 'replaceHtml' : 'uploadHtml')}
              <Input type="file" accept={htmlFiles} className="py-2" disabled={busy}
                onChange={(event) => { const input = event.currentTarget; void uploadPartial(name, input.files?.[0]).finally(() => { input.value = ''; }); }}/></Label>
            {draft && saved && <div><Button type="button" variant="outline" disabled={busy}
              onClick={() => void change('/partials', 'PUT', { revision, name, html: '' }, 'partialRemoved')}>{text('removePartial')}</Button></div>}
          </li>;
        })}
      </ul>
    </div>
    <div className="grid min-w-0 gap-3">
      <h4 className="text-sm font-medium">{text('pagesTitle')}</h4>
      <p className="text-sm text-muted-foreground">{text('pagesHelp', { count: formatCount(maxWebsitePages) })}</p>
      {pages.length || unreadable.length ? <ul className="grid gap-2">
        {pages.map((page, at) => <PageRow key={page.slug + ':' + page.title} page={page} first={at === 0} last={at === pages.length - 1} draft={draft} busy={busy} change={change} refuse={refuse}/>)}
        {unreadable.map((page) => <UnreadablePageRow key={'unreadable:' + page.place} page={page} draft={draft} busy={busy} change={change}/>)}
      </ul> : <p className="text-sm text-muted-foreground">{text('noPages')}</p>}
      {full ? <p className="text-sm text-muted-foreground">{text('pagesFull', { count: formatCount(maxWebsitePages) })}</p>
        : <form key={form} className="grid min-w-0 gap-3 rounded-md border border-border p-3" onSubmit={(event) => { event.preventDefault(); void addPage(); }}>
          <h5 className="text-sm font-medium">{text('addPageTitle')}</h5>
          <Label className="grid min-w-0 gap-2">{text('pageTitleLabel')}
            <Input value={title} maxLength={40} disabled={busy} onChange={(event) => setTitle(event.currentTarget.value)}/></Label>
          <Label className="grid min-w-0 gap-2">{text('pageSlugLabel')}
            <Input value={slug} maxLength={40} disabled={busy} autoCapitalize="none" autoCorrect="off" spellCheck={false}
              onChange={(event) => setSlug(event.currentTarget.value)}/>
            <span className="break-all text-sm font-normal text-muted-foreground">{text('pageSlugHelp', { path: pagePath(slug || 'kids') })}</span></Label>
          <Label className="grid min-w-0 gap-2">{text('pageHtmlLabel')}
            <Input type="file" accept={htmlFiles} className="py-2" disabled={busy} onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)}/></Label>
          <div><Button type="submit" disabled={busy}>{text('addPage')}</Button></div>
        </form>}
    </div>
  </>;
}
