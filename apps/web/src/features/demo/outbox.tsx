// SPDX-License-Identifier: AGPL-3.0-only
import { useGymTime } from '../../lib/instant.js';
import { parseResponse } from '../../lib/response.js';
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/button.js';
import { Card } from '../../components/ui/card.js';
import { Page, PageHeader } from '../../components/ui/page.js';
import { Dialog } from '../../components/ui/dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import { t } from '../../lib/i18n.js';
import { demoContracts, outboxResponse } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
type Message = ReturnType<typeof outboxResponse.parse>['data'][number];
/** A North American number in its usual groups; any other recipient as stored. */
const recipientLabel = (recipient: string) => recipient.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '+1 ($1) $2-$3');
export function OutboxPage() {
  const { instantLabel } = useGymTime();
  const [messages, setMessages] = useState<Message[]>([]), [next, setNext] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null), [loading, setLoading] = useState(true), [error, setError] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true); setError(false);
    void api.GET('/api/demo/outbox', { params: { query: { limit: 30, ...(cursor ? { before: cursor } : {}) } }, signal: abort.signal })
      .then((result) => { if (!result.response.ok) throw new Error(); return parseResponse(outboxResponse, result.data); })
      .then((body) => { setMessages((current) => cursor ? [...current, ...body.data] : body.data); setNext(body.next); })
      .catch(() => { if (!abort.signal.aborted) setError(true); })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [cursor, retry]);
  const selected = messages.find((message) => message.id === preview);
  return <Page className="max-w-4xl">
    <PageHeader title={t('demo/demo:title')} description={t('demo/demo:outboxHelp')}
      actions={<Button asChild variant="outline"><a href="/admin">{t('demo/demo:back')}</a></Button>} />
    {error && <ErrorState message={t('demo/demo:unavailable')} onRetry={() => setRetry((value) => value + 1)} />}
    {loading && <LoadingState label={t('demo/demo:loading')} />}
    {!loading && !error && messages.length === 0 && <EmptyState title={t('demo/demo:empty')} description={t('demo/demo:emptyHelp')} />}
    {messages.map((message) => <Card key={message.id}>
      <h2 className="text-lg font-semibold">{message.channel === 'sms' ? t('demo/demo:sms') : message.subject}</h2>
      <div className="space-y-3">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t('demo/demo:recipient')}</dt><dd className="break-all">{recipientLabel(message.recipient)}</dd>
          <dt className="text-muted-foreground">{t('demo/demo:sent')}</dt><dd><time dateTime={message.sentAt}>{instantLabel(message.sentAt)}</time></dd>
        </dl>
        <pre className="whitespace-pre-wrap font-sans">{message.text}</pre>
        {message.channel === 'email' && <Button type="button" variant="outline" onClick={() => setPreview(message.id)}>{t('demo/demo:html')}</Button>}
      </div>
    </Card>)}
    {next && <Button type="button" disabled={loading} onClick={() => setCursor(next)}>{t('demo/demo:more')}</Button>}
    {selected && <Dialog title={selected.subject} closeLabel={t('demo/demo:closePreview')} onClose={() => setPreview(null)} size="wide">
      <iframe title={selected.subject} sandbox="" referrerPolicy="no-referrer" className="h-[60dvh] w-full border border-border"
        src={demoContracts.preview.path.replace('{id}', encodeURIComponent(selected.id))} />
    </Dialog>}
  </Page>;
}
