// SPDX-License-Identifier: AGPL-3.0-only
import { englishLanguage, languagePacks } from '@plaingym/shared';
import { demoTestCard, leaderboardStyles } from '@plaingym/shared/contracts';
import { useMemo, useState } from 'react';
import { DemoIcon } from '../../components/demo-icon.js';
import { pageLanguage, t } from '../../lib/i18n.js';
import { Page, PageHeader, PageSection } from '../../components/ui/page.js';
import { Card } from '../../components/ui/card.js';
import { Button } from '../../components/ui/button.js';
import { Disclosure } from '../../components/ui/disclosure.js';
import { DemoMenuLink, useDemoExpiry, useDemoJoin, useDemoLogin, useDemoMenu, useDemoMode } from './notice.js';
import { instantLabel } from '../../lib/instant.js';
import { CreateCopyButton } from './copy.js';
import { qrDataUrl } from '../../lib/qr.js';
import { SwitchGymType, useDemoRanks } from './flavours.js';

const roles = ['owner', 'coach', 'student'] as const;
/** Each gym screen the start page offers beside the leaderboard's own card, with its label's key. */
const gymScreens = [['display', 'screenDisplay'], ['creed', 'screenCreed'], ['timer', 'screenTimer']] as const;
const leaderboardPath = '/api/demo/screens/leaderboard';

function TestCard() {
  const [status, setStatus] = useState<'copyCard' | 'copied' | 'copyFailed'>('copyCard');
  return <div className="space-y-2">
    {/* The number sits outside the button, so it stays selectable when the clipboard is unavailable. */}
    <p className="w-fit max-w-full rounded-md border border-border bg-muted px-3 py-2 font-mono text-base whitespace-nowrap">
      <span className="sr-only">{t('demo/landing:testCard')}: </span><span className="select-all">{demoTestCard}</span></p>
    <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => {
      void navigator.clipboard?.writeText(demoTestCard.replaceAll(' ', '')).then(() => setStatus('copied'), () => setStatus('copyFailed'));
      if (!navigator.clipboard) setStatus('copyFailed');
    }}>{t('demo/landing:copyCard')}</Button>
    <p role="status" className="text-sm text-muted-foreground">{status !== 'copyCard' ? t(`demo/landing:${status}`) : ''}</p>
  </div>;
}

/** A role card's help: the coach's and the student's speak of attendance and class packs in a gym without ranks. */
function roleHelp(role: typeof roles[number], ranks: boolean): string {
  if (role === 'owner') return 'demo/demo:ownerHelp';
  if (role === 'coach') return ranks ? 'demo/demo:coachHelp' : 'demo/landing:coachHelpNoRanks';
  return ranks ? 'demo/landing:studentHelp' : 'demo/landing:studentHelpNoRanks';
}
/** A step that signs in as the owner and opens an admin page, for the start page's ranks or class packs step. */
function StepCard({ title, help, links }: { title: string; help: string; links: readonly (readonly [`/admin/${string}`, string])[] }) {
  const { login, pending } = useDemoLogin();
  return <Card className="p-4 sm:p-6">
    <PageSection title={title}>
      <p>{help}</p>
      <div className="grid gap-2 sm:grid-cols-2">{links.map(([path, label]) => <Button key={path} type="button" variant="outline" className="min-h-11 w-full"
        disabled={pending} onClick={() => { void login('owner', path); }}>{label}</Button>)}</div>
    </PageSection>
  </Card>;
}
/** A gym with ranks: who is ready for a promotion. */
function RanksStep() {
  return <StepCard title={t('demo/landing:ranksTitle')} help={t('demo/landing:ranksHelp')} links={[['/admin/ranks', t('demo/landing:ranksOpen')]]} />;
}
/** A gym without ranks: class packs and attendance, in place of the ranks step. */
function PacksStep() {
  return <StepCard title={t('demo/landing:packsTitle')} help={t('demo/landing:packsHelp')}
    links={[['/admin/billing/plans', t('demo/landing:packsOpen')], ['/admin/reports', t('demo/landing:attendanceOpen')]]} />;
}

export function DemoPage() {
  const mode = useDemoMode();
  if (mode === 'sandbox' || mode === 'showcase') return <SandboxLanding />;
  return <main id="main-content" className="flex-1 p-4 sm:p-6">
    <Page className="max-w-4xl">
      <PageHeader title={t('demo/demo:inactiveTitle')} description={t('demo/demo:inactiveHelp')} />
      <div className="sm:max-w-sm"><DemoMenuLink href="/login">{t('demo/demo:signIn')}</DemoMenuLink></div>
    </Page>
  </main>;
}

/** A sandbox's start page: one-click roles and joined members, the public join with the test card, and the kiosk.
 * Navigation is a menu link and signing in is a button, as in the demo menu. The demo controls report sign-in failures. */
function SandboxLanding() {
  const { login, pending } = useDemoLogin(), join = useDemoJoin(), members = useDemoMenu().data?.members ?? [], expires = useDemoExpiry();
  const showcase = useDemoMode() === 'showcase', ranks = useDemoRanks();
  return <main id="main-content" className="flex-1 p-4 sm:p-6">
    <Page className="max-w-4xl">
      <div className="rounded-xl border-t-4 border-primary bg-secondary p-5 sm:p-8">
        <PageHeader title={t('demo/landing:title')} description={t(join ? 'demo/landing:intro' : 'demo/landing:introWithoutJoin')} />
        {/* The shared demo's way to a private copy, also in the Demo menu. */}
        {showcase && <div className="mt-4 space-y-3"><p>{t('demo/demo:copyHelp')}</p><CreateCopyButton /></div>}
        <div className="mt-6 sm:max-w-sm"><SwitchGymType headingId="demo-start-switch" headingClassName="text-base font-semibold" /></div>
      </div>
      <PageSection title={t('demo/landing:rolesTitle')}>
        <div className="grid gap-4 md:grid-cols-3">{roles.map((role) => <Card key={role} className="flex flex-col gap-3 p-4 sm:p-6">
          <span className="w-fit rounded-lg bg-secondary p-3 text-primary"><DemoIcon name={role} /></span>
          <h3 className="text-lg font-semibold">{t(`demo/demo:${role}Label`)}</h3>
          <p className="flex-1">{t(roleHelp(role, ranks))}</p>
          {/* Signing in as the owner is where most visitors start: the page's one primary action, unless the shared demo
            offers a private copy, which is its primary. */}
          <Button type="button" variant={role === 'owner' && !showcase ? 'default' : 'outline'} className="w-full" disabled={pending} onClick={() => { void login(role); }}>{t(`demo/demo:${role}`)}</Button>
        </Card>)}</div>
        {members.length > 0 && <Card className="space-y-3 p-4 sm:p-6">
          <h3 className="text-lg font-semibold">{t('demo/landing:joinedTitle')}</h3><p>{t('demo/landing:joinedHelp')}</p>
          <div className="grid gap-2 sm:grid-cols-2">{members.map((member) => <Button key={member.id} type="button" variant="outline" className="w-full"
            disabled={pending} onClick={() => { void login({ member: member.id }); }}>
            <span className="min-w-0 truncate">{t('demo/demo:member', { name: member.name })}</span></Button>)}</div>
        </Card>}
      </PageSection>
      <Card className="p-4 sm:p-6">
        <PageSection title={t('demo/landing:joinTitle')} {...(join ? {} : { description: t('demo/landing:joinUnavailable') })}>
          {join && <ol className="grid gap-5 md:grid-cols-3">
            <li className="min-w-0 space-y-3"><StepNumber number={1} /><p>{t('demo/landing:joinStepPlan')}</p><DemoMenuLink href="/join">{t('demo/landing:joinOpen')}</DemoMenuLink></li>
            <li className="min-w-0 space-y-3"><StepNumber number={2} /><p>{t('demo/landing:joinStepPay')}</p><TestCard /></li>
            <li className="min-w-0 space-y-3"><StepNumber number={3} /><p>{t('demo/landing:joinStepSignIn')}</p>
              <Button type="button" variant="outline" className="w-full" disabled={pending} onClick={() => { void login('owner', '/admin/outbox'); }}>{t('demo/landing:outboxOpen')}</Button></li>
          </ol>}
        </PageSection>
      </Card>
      {ranks ? <RanksStep /> : <PacksStep />}
      <Card className="p-4 sm:p-6">
        <span className="mb-4 inline-flex rounded-lg bg-secondary p-3 text-primary"><DemoIcon name="kiosk" /></span>
        <PageSection title={t('demo/landing:kioskTitle')}>
          <p>{t('demo/landing:kioskHelp')}</p><DemoMenuLink href="/kiosk">{t('demo/landing:kioskOpen')}</DemoMenuLink>
        </PageSection>
      </Card>
      <LeaderboardCard showcase={showcase} />
      <GymScreens showcase={showcase} />
      {expires && <p className="text-sm text-muted-foreground" data-demo-deletion>{t('demo/demo:banner', { time: instantLabel(expires) })}</p>}
    </Page>
  </main>;
}

/** A QR code of this host's `path`; empty when the address is too long for a code, which leaves its link. */
function codeOf(path: string) {
  try { return qrDataUrl(window.location.origin + path); } catch { return ''; }
}

/** The leaderboard's own card: a picture of its podium, its link (and, in a private copy, a QR code of it), a link to
 * it in each board style (for that visitor only, nothing saved), and where the student turns their photo on the board
 * off. */
function LeaderboardCard({ showcase }: { showcase: boolean }) {
  const code = useMemo(() => showcase ? '' : codeOf(leaderboardPath), [showcase]), name = t('demo/landing:leaderboardTitle');
  // The picture's address names the page's language; the server has one for each maintained pack, English without a name.
  const language = languagePacks.find((pack) => pack.maintained && pack.tag !== englishLanguage && pack.tag === pageLanguage());
  const address = (theme: 'light' | 'dark', density: '1x' | '2x') =>
    `/api/demo/leaderboard-picture/${theme}-${density}` + (language ? `?language=${language.tag}` : '');
  const picture = (theme: 'light' | 'dark', className: string) => <img className={'h-auto w-full rounded-md border border-border ' + className}
    width={1280} height={720} loading="lazy" alt={t('demo/landing:leaderboardPicture')} src={address(theme, '1x')}
    srcSet={`${address(theme, '1x')} 1x, ${address(theme, '2x')} 2x`} />;
  return <Card className="border-t-4 border-t-primary p-4 sm:p-6" data-demo-leaderboard>
    <span className="mb-4 inline-flex rounded-lg bg-secondary p-3 text-primary"><DemoIcon name="leaderboard" /></span>
    <PageSection title={name}>
      <div className="grid gap-6 md:grid-cols-2">
        {/* Only the picture of the current theme is shown, and so loaded. */}
        <div className="min-w-0">{picture('light', 'dark:hidden')}{picture('dark', 'hidden dark:block')}</div>
        <div className="min-w-0 space-y-4">
          <p>{t('demo/landing:leaderboardHelp')}</p>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            {code && <img className="aspect-square w-full max-w-36 rounded-md border border-border" width={144} height={144}
              src={code} alt={t('demo/landing:screenCode', { name })} />}
            <div className="min-w-0 flex-1"><DemoMenuLink href={leaderboardPath}>{t('demo/landing:leaderboardOpen')}</DemoMenuLink></div>
          </div>
        </div>
      </div>
      <nav className="space-y-2" aria-label={t('demo/landing:leaderboardStyles')}>
        <h3 className="text-lg font-semibold">{t('demo/landing:leaderboardStyles')}</h3>
        <p>{t('demo/landing:leaderboardStylesHelp')}</p>
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">{leaderboardStyles.map((style) => <li key={style} className="min-w-0">
          <DemoMenuLink href={`${leaderboardPath}?style=${style}`}>{t(`displays/leaderboard:style.${style}`)}</DemoMenuLink>
        </li>)}</ul>
      </nav>
      <Disclosure summary={t('demo/landing:leaderboardPhotos')}>
        <p>{t('demo/landing:leaderboardPhotosHelp')}</p>
        <p>{t(showcase ? 'demo/landing:leaderboardStudentShowcase' : 'demo/landing:leaderboardStudent')}</p>
      </Disclosure>
    </PageSection>
  </Card>;
}

/** The gym's display pages, to put on a tablet or TV: each as a link, which the server answers with the page under
 * this gym's own display link, and in a private copy also as a QR code of the same address. The showcase offers no
 * codes: it is replaced by another gym from time to time, and a tablet left on the old gym's page would find it gone. */
function GymScreens({ showcase }: { showcase: boolean }) {
  const screens = useMemo(() => gymScreens.map(([screen, key]) => {
    const path = `/api/demo/screens/${screen}`;
    return { screen, key, path, code: showcase ? '' : codeOf(path) };
  }), [showcase]);
  return <Card className="p-4 sm:p-6">
    <span className="mb-4 inline-flex rounded-lg bg-secondary p-3 text-primary"><DemoIcon name="displays" /></span>
    <PageSection title={t('demo/landing:screensTitle')}>
      <p>{t(showcase ? 'demo/landing:screensHelpShowcase' : 'demo/landing:screensHelp')}</p>
      <ul className="grid gap-4 sm:grid-cols-3">{screens.map(({ screen, key, path, code }) => {
        const name = t(`demo/landing:${key}`);
        return <li key={screen} className="flex min-w-0 flex-col justify-between gap-2">
          {/* The code draws its own white ground, so it scans in the dark theme too. */}
          {code && <img className="mx-auto aspect-square w-full max-w-44 rounded-md border border-border" width={176} height={176}
            src={code} alt={t('demo/landing:screenCode', { name })} />}
          <DemoMenuLink href={path}>{name}</DemoMenuLink>
        </li>;
      })}</ul>
      {!showcase && <p>{t('demo/landing:screensPhone')}</p>}
    </PageSection>
  </Card>;
}

function StepNumber({ number }: { number: number }) {
  return <span aria-hidden="true" className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-primary font-semibold text-primary-foreground">{number}</span>;
}
