// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useMemo, useState } from 'react';
import {
  maxWebsiteDesignAssets, maxWebsiteDesignAssetsBytes, maxWebsiteDesignCssBytes, maxWebsitePageBytes, maxWebsitePages, maxWebsitePartialBytes, websiteContracts,
  websiteDesignAssetNameSchema, websiteDesignResponseSchema, type WebsiteDesign, type WebsiteDesignMode, type WebsiteDesignState,
} from '@plaingym/shared/contracts';
import { parseResponse } from '../../lib/response.js';
import { readRefusal } from '../../lib/api.js';
import { formatCount } from '../../lib/count.js';
import { useGymTime } from '../../lib/instant.js';
import { t } from '../../lib/i18n.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Disclosure } from '../../components/ui/disclosure.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { FormMessage } from '../../components/ui/alert.js';
import { ErrorState, LoadingState } from '../../components/ui/states.js';
import { DesignHtml } from './design-html.js';

const text = (key: string, values?: Record<string, string>) => t('website/design:' + key, values);
const kilobytes = (bytes: number) => text('kilobytes', { size: formatCount(Math.max(1, Math.ceil(bytes / 1024))) });
const designPath = websiteContracts.design.path;
type Action = 'publish' | 'discard' | 'rollback' | 'reset';
type Refused = { status: number; details: Record<string, string[]> | undefined };
/** The reasons the server gives for a refused stylesheet, file, HTML or page, each with its own message. */
const cssReasons = new Set(['parse', 'too_large', 'import', 'url', 'script', 'escape', 'style_end', 'layer']);
const assetReasons = new Set(['too_large', 'type', 'count', 'total', 'in_use', 'in_use_html']);
const htmlReasons = new Set(['too_large', 'document', 'script', 'style', 'handler', 'form', 'embed', 'element', 'attribute', 'url', 'image', 'placeholder',
  'placeholder_place', 'depth']);
const pageReasons = new Set(['html', 'count']);

/** A refusal as one message: what was wrong with the stylesheet, file, HTML or page, a change made elsewhere, or a general failure. */
function refusalText({ status, details }: Refused) {
  const css = details?.css?.[0], asset = details?.asset?.[0], html = details?.html?.[0], page = details?.page?.[0];
  const line = details?.line?.[0], detail = details?.detail?.[0];
  const where = line ? ' ' + text('css.line', { line }) : '';
  if (css && cssReasons.has(css)) return text('css.' + css, { line: line ?? '?', detail: detail ?? '' }) + where;
  if (html && htmlReasons.has(html)) return text('html.' + html, { detail: detail ?? '' }) + where;
  if (page && pageReasons.has(page)) return text('page.' + page);
  if (asset && assetReasons.has(asset)) return text('asset.' + asset);
  if (details?.design?.[0] === 'empty') return text('publishEmpty');
  if (status === 403) return text('uploadsOff');
  if (status === 409) return text('conflict');
  if (status === 400) return text('invalid');
  return text('error');
}
/** A request to the design API at `path`, with a JSON body unless it reads. */
async function send(path: string, method: string, body?: unknown): Promise<WebsiteDesignState> {
  return answer(await fetch(path, { method, credentials: 'same-origin',
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
}
const call = (method: string, body?: unknown) => send(designPath, method, body);
async function answer(response: Response): Promise<WebsiteDesignState> {
  if (!response.ok) {
    const refusal = await readRefusal(response);
    const body = (refusal.body ?? null) as { error?: { details?: Record<string, string[]> } } | null;
    throw Object.assign(new Error('Design request refused'), { refused: { status: response.status, details: body?.error?.details } satisfies Refused });
  }
  return parseResponse(websiteDesignResponseSchema, await response.json()).data;
}
/** A stored stylesheet this release's check refuses: the website can't serve it, so it asks for a fixed upload. */
function CssRefusal({ which, refusal }: { which: 'Draft' | 'Published'; refusal: NonNullable<WebsiteDesign['cssRefusal']> }) {
  const reason = text('cssWhy.' + refusal.reason) + (refusal.line ? ' ' + text('css.line', { line: String(refusal.line) }) : '');
  return <section className="space-y-2 rounded-lg border border-destructive p-4" aria-label={text('cssRefusedTitle' + which)}>
    <h3 className="text-base font-semibold">{text('cssRefusedTitle' + which)}</h3>
    <p className="text-sm [overflow-wrap:anywhere]">{text('cssRefusedBody' + which, { reason })}</p>
  </section>;
}
async function base64Of(file: File) {
  let binary = '';
  for (const byte of new Uint8Array(await file.arrayBuffer())) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The website's own design: a stylesheet and its images and fonts, edited as a draft, previewed, then published. The
 * published design can be rolled back to the one before it, or reset so the website uses the default theme again.
 */
export function WebsiteDesignSettings() {
  const time = useGymTime();
  const [design, setDesign] = useState<WebsiteDesignState | null>(null);
  const [failed, setFailed] = useState(false), [busy, setBusy] = useState(false), [confirming, setConfirming] = useState<Action | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const shown = useMemo(() => message && { kind: message.error ? 'alert' as const : 'status' as const, text: message.text }, [message]);
  async function load() {
    setFailed(false);
    try { setDesign(await call('GET')); } catch { setFailed(true); }
  }
  useEffect(() => { void load(); }, []);
  /** Runs one change and shows its outcome; answers whether it was saved. */
  async function run(change: () => Promise<WebsiteDesignState>, done: string) {
    setBusy(true); setMessage(null);
    try { setDesign(await change()); setMessage({ text: text(done), error: false }); return true; }
    catch (error) {
      const refused = (error as { refused?: Refused }).refused;
      setMessage({ text: refused ? refusalText(refused) : text('error'), error: true });
      if (refused?.status === 409) void load();
      return false;
    } finally { setBusy(false); setConfirming(null); }
  }
  if (!design) return failed ? <ErrorState message={text('error')} onRetry={() => void load()} retryLabel={text('reload')}/> : <LoadingState label={text('loading')}/>;
  const { draft, published, previous } = design, revision = draft?.revision ?? null;
  const current: WebsiteDesign | null = draft ?? published;
  // A draft with no stylesheet and no HTML would publish the default theme as "your design"; the server refuses it too.
  const empty = !!draft && draft.cssBytes === null && !draft.partials.length && !draft.pages.length;
  const mode: WebsiteDesignMode = current?.mode ?? 'extend';
  async function uploadCss(file: File | undefined) {
    if (!file) return;
    if (file.size > maxWebsiteDesignCssBytes) { setMessage({ text: text('css.too_large'), error: true }); return; }
    const css = await file.text();
    await run(() => call('PUT', { revision, mode, css }), 'cssSaved');
  }
  async function uploadAsset(file: File | undefined) {
    if (!file) return;
    if (!websiteDesignAssetNameSchema.safeParse(file.name).success) { setMessage({ text: text('asset.name'), error: true }); return; }
    await run(async () => send(designPath + '/assets', 'POST', { revision, name: file.name, base64: await base64Of(file) }), 'assetSaved');
  }
  const confirmations: Record<Action, { title: string; body: string; act: () => Promise<WebsiteDesignState>; done: string }> = {
    publish: { title: text('publishTitle'), body: text('publishBody'), act: () => send(designPath + '/publish', 'POST', { revision }), done: 'publishedDone' },
    discard: { title: text('discardTitle'), body: text('discardBody'), act: () => call('DELETE', { revision }), done: 'discarded' },
    rollback: { title: text('rollbackTitle'), body: text('rollbackBody'), act: () => send(designPath + '/rollback', 'POST', { publishedId: published?.id ?? null }), done: 'rolledBack' },
    reset: { title: text('resetTitle'), body: text('resetBody'), act: () => send(designPath + '/reset', 'POST', { publishedId: published?.id ?? null }), done: 'resetDone' },
  };
  const confirm = confirming && confirmations[confirming];
  const total = (draft?.assets ?? []).reduce((sum, asset) => sum + asset.bytes, 0);
  return <div className="min-w-0 space-y-6">
    <h2 className="text-lg font-semibold">{text('title')}</h2>
    <p className="text-sm text-muted-foreground">{text('help')}</p>
    <Disclosure summary={text('rulesTitle')}>
      <ul className="list-disc space-y-1 pl-5">
        {['rulesCss', 'rulesUrl', 'rulesRefused', 'rulesAssets', 'rulesModes', 'rulesHtml', 'rulesHtmlRefused', 'rulesHtmlAddresses', 'rulesPlaceholders',
          'rulesBlocks'].map((key) => <li key={key}>{text(key, {
          css: formatCount(maxWebsiteDesignCssBytes / 1024), assets: formatCount(maxWebsiteDesignAssetsBytes / 1024 / 1024), count: formatCount(maxWebsiteDesignAssets),
          partial: formatCount(maxWebsitePartialBytes / 1024), page: formatCount(maxWebsitePageBytes / 1024), pages: formatCount(maxWebsitePages) })}</li>)}
      </ul>
    </Disclosure>
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">{text('kitHelp')}</p>
      <a href="/api/website/design/kit" download
        className="inline-flex min-h-11 items-center justify-center rounded-md border border-border px-4 font-medium underline-offset-4 hover:bg-muted">{text('kit')}</a>
    </div>
    <FormMessage message={shown}/>
    {draft?.cssRefusal && <CssRefusal which="Draft" refusal={draft.cssRefusal}/>}
    {published?.cssRefusal && <CssRefusal which="Published" refusal={published.cssRefusal}/>}
    {!!design.warnings?.length && <section className="space-y-2 rounded-lg border border-border p-4" aria-label={text('warningsTitle')}>
      <h3 className="text-base font-semibold">{text('warningsTitle')}</h3>
      <p className="text-sm text-muted-foreground">{text('warningsHelp')}</p>
      <ul className="list-disc space-y-1 pl-5 text-sm [overflow-wrap:anywhere]">
        {/* The index keeps keys apart when a minified sheet repeats a selector on one line. */}
        {design.warnings.map((warning, index) => <li key={index}>
          {warning.kind === 'selector' ? text('warningSelector', { line: String(warning.line), name: warning.name })
            : text('warningContrast', { line: String(warning.line), selector: warning.selector,
              ratio: formatCount(warning.ratio), minimum: formatCount(warning.minimum) })}
        </li>)}
      </ul>
    </section>}
    <section className="space-y-3 rounded-lg border border-border p-4" aria-label={text('liveTitle')}>
      <h3 className="text-base font-semibold">{text('liveTitle')}</h3>
      <p className="text-sm">{published ? text('liveDesign', { date: time.instantLabel(published.publishedAt!), mode: text('mode.' + published.mode) }) : text('liveDefault')}</p>
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
        <Button type="button" variant="outline" disabled={busy || !previous} onClick={() => setConfirming('rollback')}>{text('rollback')}</Button>
        <Button type="button" variant="outline" disabled={busy || !published} onClick={() => setConfirming('reset')}>{text('reset')}</Button>
      </div>
      {!previous && <p className="text-sm text-muted-foreground">{text('noPrevious')}</p>}
    </section>
    <section className="space-y-4" aria-label={text('draftTitle')}>
      <h3 className="text-base font-semibold">{text('draftTitle')}</h3>
      <p className="text-sm text-muted-foreground">{draft ? text('draftHelp') : text(published ? 'noDraftFromPublished' : 'noDraft')}</p>
      <fieldset disabled={busy} className="grid min-w-0 gap-2">
        <legend className="mb-2 text-sm font-medium">{text('modeLabel')}</legend>
        {(['extend', 'replace'] as const).map((value) =>
          <Label key={value} className="flex min-h-11 items-start gap-3">
            <input type="radio" name="website-design-mode" className="mt-0.5 size-5 shrink-0 accent-primary" value={value} checked={mode === value}
              onChange={() => void run(() => call('PUT', { revision, mode: value }), 'modeSaved')}/>
            <span className="grid gap-1"><span>{text('mode.' + value)}</span><span className="text-sm font-normal text-muted-foreground">{text('modeHelp.' + value)}</span></span>
          </Label>)}
      </fieldset>
      <div className="grid min-w-0 gap-2">
        <p className="text-sm">{current?.cssBytes != null ? text('cssSize', { size: kilobytes(current.cssBytes) }) : text('noCss')}</p>
        <Label className="grid min-w-0 gap-2">{text(current?.cssBytes != null ? 'replaceCss' : 'uploadCss')}
          <Input type="file" accept=".css,text/css" className="py-2" disabled={busy}
            onChange={(event) => { const input = event.currentTarget; void uploadCss(input.files?.[0]).finally(() => { input.value = ''; }); }}/></Label>
        {draft?.cssBytes != null && <div><Button type="button" variant="outline" disabled={busy}
          onClick={() => void run(() => call('PUT', { revision, mode, css: '' }), 'cssRemoved')}>{text('removeCss')}</Button></div>}
      </div>
      <div className="grid min-w-0 gap-2">
        <h4 className="text-sm font-medium">{text('assetsTitle')}</h4>
        {current?.assets.length ? <ul className="grid gap-2">
          {current.assets.map((asset) => <li key={asset.name} className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
            <span className="min-w-0 break-all"><code>{asset.name}</code> <span className="text-sm text-muted-foreground">{kilobytes(asset.bytes)}</span></span>
            {draft && <Button type="button" variant="outline" disabled={busy}
              onClick={() => void run(() => send(designPath + '/assets', 'DELETE', { revision, name: asset.name }), 'assetRemoved')}>
              {text('removeAsset')}</Button>}
          </li>)}
        </ul> : <p className="text-sm text-muted-foreground">{text('noAssets')}</p>}
        {draft && <p className="text-sm text-muted-foreground">{text('assetsUsed', { size: kilobytes(total) })}</p>}
        <Label className="grid min-w-0 gap-2">{text('uploadAsset')}
          <Input type="file" accept=".png,.jpg,.jpeg,.webp,.woff2" className="py-2" disabled={busy}
            onChange={(event) => { const input = event.currentTarget; void uploadAsset(input.files?.[0]).finally(() => { input.value = ''; }); }}/></Label>
      </div>
      <DesignHtml draft={draft} current={current} busy={busy} refuse={(refusal) => setMessage({ text: refusal, error: true })}
        change={(path, method, body, done) => run(() => send(designPath + path, method, body), done)}/>
      {draft && <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
        <a href="/api/website/design/preview" target="_blank" rel="noreferrer"
          className="inline-flex min-h-11 items-center justify-center rounded-md border border-border px-4 font-medium underline-offset-4 hover:bg-muted">{text('preview')}</a>
        <Button type="button" disabled={busy || empty} aria-describedby={empty ? 'design-publish-hint' : undefined}
          onClick={() => setConfirming('publish')}>{text('publish')}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirming('discard')}>{text('discard')}</Button>
      </div>}
      {draft && empty && <p id="design-publish-hint" className="text-sm text-muted-foreground">{text('publishEmpty')}</p>}
    </section>
    {confirm && <Dialog title={confirm.title} closeLabel={text('cancel')} onClose={() => setConfirming(null)}>
      <p>{confirm.body}</p>
      <DialogActions>
        <Button type="button" disabled={busy} onClick={() => void run(confirm.act, confirm.done)}>{confirm.title}</Button>
        <DialogCancel type="button" variant="outline" disabled={busy}>{text('cancel')}</DialogCancel>
      </DialogActions>
    </Dialog>}
  </div>;
}
