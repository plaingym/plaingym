// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../lib/count.js';
import { useEffect, useId, useRef, useState } from 'react';
import { languagePacks, resolveLanguage } from '@plaingym/shared';
import { announcementDraftSchema, type AnnouncementDraft, type Program } from '@plaingym/shared/contracts';
import { useSmsVersions } from './sms-versions.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { CheckboxField, Textarea } from '../../components/ui/select.js';
import { Dialog, DialogActions } from '../../components/ui/dialog.js';
import { Alert } from '../../components/ui/alert.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { t } from '../../lib/i18n.js';
import type { Announcement, AnnouncementClient } from './api.js';
import { definiteRefusal, Failure, text } from './messages.js';

const statuses = ['active', 'trial', 'frozen'] as const;
/** The segments the text takes for each language that has a text reader, as the preview returns them. */
export type SmsLanguageCounts = { language: string; readers: number; segments: number }[];
export interface AnnouncementAttempt { draft: AnnouncementDraft; count: number; smsCount?: number; segments?: number;
  languages?: SmsLanguageCounts; generation: string; uncertain: boolean }
/** "1 segment", "3 segments". */
const segmentCount = (count: number) => text('segmentCount', { count, number: formatCount(count) });

export function AnnouncementEditor({ gymName, gymLanguage, programs, client, close, sent, owner = false, attempt, rememberAttempt }: {
  gymName: string; gymLanguage?: string | undefined; programs: Program[]; client: AnnouncementClient; close(): void; sent(announcement: Announcement): void;
  owner?: boolean; attempt?: AnnouncementAttempt | undefined; rememberAttempt?(attempt: AnnouncementAttempt | undefined): void;
}) {
  const [subject, setSubject] = useState(attempt?.draft.subject ?? ''), [body, setBody] = useState(attempt?.draft.body ?? '');
  const [smsEnabled, setSmsEnabled] = useState(!!attempt?.draft.sms), [smsBody, setSmsBody] = useState(attempt?.draft.sms?.body ?? '');
  const [testTo, setTestTo] = useState('');
  const previewHeading = useId();
  const smsVersions = useSmsVersions(smsEnabled, gymName, gymLanguage), composed = smsVersions(smsBody);
  // Another language's opt-out line is worth a line of its own only when it changes the segment count or the limit.
  const otherCounts = composed.all.filter(version => version.segments !== composed.main.segments
    || (version.characters > 480) !== (composed.main.characters > 480));
  const [selectedStatuses, setStatuses] = useState<AnnouncementDraft['audience']['statuses']>(attempt?.draft.audience.statuses ?? [...statuses]);
  const [programIds, setPrograms] = useState<string[]>(attempt?.draft.audience.programIds ?? []);
  const [preview, setPreview] = useState<{ draft: AnnouncementDraft; count: number; smsCount?: number; segments?: number;
    languages?: SmsLanguageCounts; capRemaining?: number; capDay?: 'today' | 'tomorrow' } | null>(attempt ?? null);
  const [confirming, setConfirming] = useState(!!attempt), [attempted, setAttempted] = useState(!!attempt);
  const [pending, setPending] = useState<'previewError' | 'testError' | 'sendError' | null>(null);
  const [error, setError] = useState<{ cause: unknown; fallback: string } | null>(null);
  const busy = pending !== null;
  const [testSent, setTestSent] = useState(false);
  const [smsTestSent, setSmsTestSent] = useState(false);
  const [startingOver, setStartingOver] = useState(false);
  const subjectInput = useRef<HTMLInputElement>(null);
  const keepAttempt = useRef<HTMLButtonElement>(null), startOver = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (startingOver) keepAttempt.current?.focus(); }, [startingOver]);
  const inFlight = useRef(false), generation = useRef<string | null>(attempt?.generation ?? null);
  const uncertain = useRef(attempt?.uncertain ?? false);
  function draft() {
    // Every language's opt-out line must fit, as the server checks; a language still loading is left to the server.
    if (smsEnabled && [composed.main, ...composed.all].some(version => version.characters > 480)) { setError({ cause: null, fallback: 'smsTooLong' }); return; }
    const parsed = announcementDraftSchema.safeParse({ subject, body, ...(smsEnabled ? { sms: { body: smsBody } } : {}), audience: { statuses: selectedStatuses, programIds } });
    if (!parsed.success) { setError({ cause: null, fallback: 'invalid' }); return; }
    return parsed.data;
  }
  async function run(operation: () => Promise<void>, fallback: 'previewError' | 'testError' | 'sendError') {
    if (inFlight.current) return;
    inFlight.current = true; setPending(fallback); setError(null); setTestSent(false); setSmsTestSent(false);
    try { await operation(); } catch (cause) { setError({ cause, fallback }); }
    finally { inFlight.current = false; setPending(null); }
  }
  function toggle<T>(values: T[], value: T, checked: boolean) { return checked ? [...values, value] : values.filter(item => item !== value); }
  return <Dialog title={text(startingOver ? 'startOverTitle' : confirming ? 'confirmTitle' : preview ? 'previewTitle' : 'compose')} closeLabel={text('close')}
    onClose={close} dismissible={!busy} unsavedChanges={!!subject || !!body}>
    <div className="min-w-0 space-y-4">
      {startingOver ? <>
        <Alert role="note">{text('startOverHelp')}</Alert>
        <DialogActions>
          <Button ref={keepAttempt} variant="outline" onClick={() => { setStartingOver(false); requestAnimationFrame(() => startOver.current?.focus()); }}>{text('keepAttempt')}</Button>
          <Button variant="destructive" onClick={() => {
            rememberAttempt?.(undefined);
            uncertain.current = false; generation.current = null;
            setPreview(null); setConfirming(false); setAttempted(false); setError(null); setTestSent(false); setStartingOver(false);
            requestAnimationFrame(() => subjectInput.current?.focus());
          }}>{text('confirmStartOver')}</Button>
        </DialogActions>
      </> : <>
      {!preview ? <form className="space-y-4" onSubmit={event => {
        event.preventDefault();
        const parsed = draft();
        if (!parsed) return;
        void run(async () => {
          const result = await client.preview(parsed);
          generation.current = crypto.randomUUID();
          setPreview({ draft: parsed, count: result.recipientCount, smsCount: result.smsRecipientCount, segments: result.smsSegments,
            ...(result.smsLanguages ? { languages: result.smsLanguages } : {}),
            ...(result.smsCapRemaining !== undefined ? { capRemaining: result.smsCapRemaining } : {}),
            ...(result.smsCapDay ? { capDay: result.smsCapDay } : {}) });
        }, 'previewError');
      }}>
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          <div><Label htmlFor="announcement-subject">{text('subject')}</Label>
            <Input ref={subjectInput} id="announcement-subject" value={subject} maxLength={150} required aria-describedby="subject-count" onChange={event => setSubject(event.target.value)} />
            <p id="subject-count" className="text-sm text-muted-foreground">{text('characters', { count: formatCount(subject.length), max: formatCount(150) })}</p></div>
          <div><Label htmlFor="announcement-body">{text('body')}</Label>
            <Textarea id="announcement-body" rows={8} value={body} maxLength={10000} required aria-describedby="body-count" onChange={event => setBody(event.target.value)} />
            <p id="body-count" className="text-sm text-muted-foreground">{text('characters', { count: formatCount(body.length), max: formatCount(10_000) })}</p></div>
          <CheckboxField label={text('includeSms')} checked={smsEnabled} onChange={event => setSmsEnabled(event.target.checked)} />
          {smsEnabled && <div className="min-w-0 space-y-2">
            <Label htmlFor="announcement-sms">{text('smsBody')}</Label>
            <Textarea id="announcement-sms" value={smsBody} maxLength={480} rows={4} required onChange={event => setSmsBody(event.target.value)} aria-describedby="sms-count" />
            <div id="sms-count" className="text-sm text-muted-foreground">
              <p>{text('smsCount', { characters: formatCount(composed.main.characters), segments: segmentCount(composed.main.segments) })}</p>
              {otherCounts.map(version => <p key={version.language}>{text('smsCountLanguage', { language: version.name,
                characters: formatCount(version.characters), segments: segmentCount(version.segments) })}</p>)}
            </div>
            <p className="whitespace-pre-wrap wrap-anywhere rounded border p-3">{composed.main.text}</p>
            <p className="text-sm text-muted-foreground">{text('smsQuietHours')}</p>
            <Label htmlFor="announcement-test-phone">{text('testTo')}</Label>
            <Input id="announcement-test-phone" type="tel" value={testTo} onChange={event => setTestTo(event.target.value)} />
            <Button type="button" variant="outline" disabled={!testTo} onClick={() => {
              const parsed = draft();
              if (parsed?.sms) void run(async () => { await client.testSms({ ...parsed, sms: parsed.sms!, testTo }); setSmsTestSent(true); setTestSent(true); }, 'testError');
            }}>{text('testSms')}</Button>
          </div>}
          <fieldset className="space-y-2" aria-labelledby="announcement-statuses-title">
            <div className="flex items-center gap-1"><span id="announcement-statuses-title" className="font-medium">{text('statuses')}</span>
              <HelpTip label={text('statuses')}>{text('statusHelp')}</HelpTip></div>
            {statuses.map(status => <CheckboxField key={status} label={text(status)} checked={selectedStatuses.includes(status)}
              onChange={event => setStatuses(toggle(selectedStatuses, status, event.target.checked))} />)}</fieldset>
          <fieldset className="min-w-0 space-y-2" aria-labelledby="announcement-programs-title">
            <div className="flex items-center gap-1"><span id="announcement-programs-title" className="font-medium">{text('programs')}</span>
              <HelpTip label={text('programs')}>{text('programHelp')}</HelpTip></div>
            <div className="max-h-64 overflow-y-auto">{programs.map(program => <CheckboxField key={program.id}
              label={program.name} checked={programIds.includes(program.id)} disabled={programIds.length >= 100 && !programIds.includes(program.id)}
              onChange={event => setPrograms(toggle(programIds, program.id, event.target.checked))} />)}</div></fieldset>
          <DialogActions>
            <Button type="submit" className="w-full sm:w-auto">{text(busy ? 'working' : 'preview')}</Button>
            <Button type="button" variant="outline" onClick={() => {
              const parsed = draft();
              if (parsed) void run(async () => { await client.test(parsed); setTestSent(true); }, 'testError');
            }}>{text('test')}</Button>
          </DialogActions>
        </fieldset>
      </form> : <>
        <div>
          <div className="flex items-center gap-1"><h3 className="font-medium">{text('audience')}</h3>
            <HelpTip label={text('audience')}>{text('audienceHelp')}</HelpTip></div>
          <p>{text(preview.draft.sms ? 'emailRecipients' : 'recipients', { count: preview.count, number: formatCount(preview.count) })}</p>
        </div>
        {preview.draft.sms && <section className="min-w-0 space-y-2 rounded-xl border p-4">
          {/* The server counts each language's readers; with no text recipient yet the list is empty and the count is the largest. */}
          {(() => {
            const recipients = text('textRecipients', { count: preview.smsCount ?? 0, number: formatCount(preview.smsCount ?? 0) });
            // The gym's language first, then the packs' order, as the composer lists them.
            const gym = resolveLanguage([gymLanguage]), rank = (tag: string) => tag === gym ? -1 : languagePacks.findIndex(pack => pack.tag === tag);
            const languages = [...(preview.languages ?? [])].sort((a, b) => rank(a.language) - rank(b.language));
            if (new Set(languages.map(item => item.segments)).size > 1) return <>
              <p>{recipients}</p>
              {languages.map(item => <p key={item.language}>{text('smsRecipientsLanguage', {
                language: languagePacks.find(pack => pack.tag === item.language)?.name ?? item.language,
                recipients: text('textRecipients', { count: item.readers, number: formatCount(item.readers) }),
                segments: segmentCount(item.segments) })}</p>)}
            </>;
            // With no text recipient yet, other languages may take fewer segments than the largest count.
            const upTo = languages.length === 0 && new Set(smsVersions(preview.draft.sms.body).all.map(version => version.segments)).size > 1;
            return <p>{text(upTo ? 'smsRecipientsUpTo' : 'smsRecipients', { recipients, segments: segmentCount(preview.segments ?? 0) })}</p>;
          })()}
          {preview.capRemaining !== undefined && preview.capDay && (preview.smsCount ?? 0) > preview.capRemaining && <Alert role="note">
            {text(`smsCapWarning_${preview.capDay}`, { remaining: formatCount(preview.capRemaining),
              over: formatCount((preview.smsCount ?? 0) - preview.capRemaining), count: formatCount(preview.smsCount ?? 0) })}</Alert>}
          <p className="whitespace-pre-wrap wrap-anywhere">{smsVersions(preview.draft.sms.body).main.text}</p>
          <p className="text-sm text-muted-foreground">{text('smsQuietHours')}</p>
        </section>}
        <div className="flex items-center gap-1"><h3 id={previewHeading} className="font-medium">{text('messagePreview')}</h3>
          <HelpTip label={text('messagePreview')}>{text('testHelp')}</HelpTip></div>
        <section aria-labelledby={previewHeading} className="min-w-0 space-y-4 rounded-xl border border-border p-4">
          <h3 className="font-semibold">{preview.draft.subject}</h3>
          <p>{gymName}</p>
          <p className="whitespace-pre-wrap">{preview.draft.body}</p>
          <p className="border-t border-border pt-4 text-sm text-muted-foreground">{t('announcements/send:unsubscribe')}</p>
        </section>
        {confirming && <Alert role="note">{text('confirmHelp')}</Alert>}
        {preview.count + (preview.smsCount ?? 0) === 0 && <Alert role="note">{text('noRecipients')}</Alert>}
        <DialogActions>
          {!attempted && <Button variant="outline" disabled={busy} onClick={() => { setPreview(null); setConfirming(false); setError(null); setTestSent(false); }}>{text('edit')}</Button>}
          <Button variant="outline" disabled={busy} onClick={() => void run(async () => { await client.test(preview.draft); setTestSent(true); }, 'testError')}>{text('test')}</Button>
          {!confirming ? <Button disabled={busy || preview.count + (preview.smsCount ?? 0) === 0} onClick={() => { setConfirming(true); setError(null); setTestSent(false); }}>{text('continue')}</Button>
            : <Button disabled={busy || preview.count + (preview.smsCount ?? 0) === 0} onClick={() => void run(async () => {
              const retained = (): AnnouncementAttempt => ({ draft: preview.draft, count: preview.count,
                ...(preview.smsCount !== undefined ? { smsCount: preview.smsCount } : {}),
                ...(preview.segments !== undefined ? { segments: preview.segments } : {}),
                ...(preview.languages ? { languages: preview.languages } : {}),
                generation: generation.current!, uncertain: true });
              setAttempted(true);
              // Retain an in-flight request conservatively in case the dialog is remounted.
              rememberAttempt?.(retained());
              let result: Announcement;
              try { result = await client.send({ ...preview.draft, sendGeneration: generation.current!, confirm: true }); }
              catch (cause) {
                if (definiteRefusal(cause) && !uncertain.current) { setAttempted(false); rememberAttempt?.(undefined); }
                else {
                  // A refusal of this retry cannot settle an earlier request whose response was lost.
                  uncertain.current = true;
                  rememberAttempt?.(retained());
                }
                throw cause;
              }
              rememberAttempt?.(undefined);
              sent(result);
            }, 'sendError')}>{pending === 'sendError' ? text('sending') : preview.draft.sms
              ? text('confirmSms', { emails: text('emailCount', { count: preview.count, number: formatCount(preview.count) }),
                texts: text('textCount', { count: preview.smsCount ?? 0, number: formatCount(preview.smsCount ?? 0) }) })
              : text('confirm', { count: preview.count, number: formatCount(preview.count) })}</Button>}
        </DialogActions>
      </>}
      {testSent && <Alert role="status">{text(smsTestSent ? 'smsTestSent' : 'testSent')}</Alert>}
      {attempted && !busy && <Alert role="note" className="space-y-3">
        <p>{text('retainedAttempt')}</p>
        <Button ref={startOver} variant="outline" onClick={() => setStartingOver(true)}>{text('startOver')}</Button>
      </Alert>}
      {error && <Failure error={error.cause} fallback={error.fallback} owner={owner} retrySame={error.fallback === 'sendError' && uncertain.current} />}
      </>}
    </div>
  </Dialog>;
}
