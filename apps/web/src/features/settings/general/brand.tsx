// SPDX-License-Identifier: AGPL-3.0-only
/** The Brand part of the gym details form: the tokens beyond the logo and brand color, and the display background. */
import { useEffect, useId, useState, type ReactNode } from 'react';
import { brandCorners, brandFontNames, brandFonts, brandSchemes, uploadedFontChoice } from '@plaingym/shared/brand';
import { maxDisplayBackgroundBytes, type GymBranding, type GymSettings } from '@plaingym/shared/contracts';
import { FormMessage } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { HelpTip } from '../../../components/ui/help-tip.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { Select } from '../../../components/ui/select.js';
import { api } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { prepareImage } from '../../website/images.js';
import { SaveTimeoutError, type useGymSettings } from '../gym-settings.js';

const text = (key: string) => t('settings/settings:' + key);
const colors = ['accentColor', 'backgroundColor', 'surfaceColor'] as const;
const choices = ['headingFont', 'bodyFont', 'cornerRadius', 'displayScheme'] as const;
export const brandFields = [...colors, ...choices] as const;
export type BrandField = typeof brandFields[number];
/** What a color picker shows while the gym keeps the default. */
const suggested: Record<typeof colors[number], string> = { accentColor: '#b45309', backgroundColor: '#ffffff', surfaceColor: '#ffffff' };

/**
 * The tokens a save sends: each chosen value, null for one the gym had and now leaves at its default, and nothing for
 * one it never chose.
 */
export function brandTokens(form: FormData, stored: GymBranding): BrandChanges {
  const changes: Partial<Record<BrandField, string | null>> = {};
  for (const field of brandFields) {
    // A color picker always holds a color: only one marked custom counts.
    const counts = !(colors as readonly string[]).includes(field) || form.has('custom-' + field);
    const value = counts ? String(form.get(field) ?? '') : '';
    if (value) changes[field] = value;
    else if (stored[field]) changes[field] = null;
  }
  // The selects offer only the contract's values, and the server checks them again.
  return changes as BrandChanges;
}
type BrandChanges = { [Field in BrandField]?: Exclude<GymBranding[Field], undefined> };

interface Refusal { error: string | false; errorId: string }
type Invalid = (name: BrandField) => { 'aria-invalid': boolean; 'aria-describedby': string | undefined; onChange: () => void };

function ColorChoice({ field, stored, invalid, refusal }: { field: typeof colors[number]; stored: string | null | undefined; invalid: ReturnType<Invalid>; refusal: Refusal }) {
  const [custom, setCustom] = useState(!!stored);
  const { onChange, ...marks } = invalid;
  return <div className="grid min-w-0 content-start gap-1">
    <span className="text-sm font-medium" aria-hidden="true">{text(field)}</span>
    <div className="flex min-h-11 flex-wrap items-center gap-3">
      <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
        <input type="checkbox" name={'custom-' + field} className="size-5 shrink-0 accent-primary" checked={custom}
          aria-label={text('custom.' + field)} onChange={(event) => { setCustom(event.target.checked); onChange(); }}/>
        <span>{text('customColor')}</span>
      </label>
      <Input type="color" name={field} aria-label={text(field)} className="w-24 p-1" defaultValue={stored ?? suggested[field]}
        {...marks} onChange={() => { setCustom(true); onChange(); }}/>
    </div>
    {refusal.error && <p id={refusal.errorId} role="alert" className="text-sm text-destructive">{refusal.error}</p>}
  </div>;
}
function Choice({ field, stored, fallback, options, invalid, refusal }: { field: typeof choices[number]; stored: string | null | undefined;
  fallback: string; options: readonly (readonly [string, string])[]; invalid: ReturnType<Invalid>; refusal: Refusal }) {
  return <div className="grid min-w-0 content-start gap-2">
    <Label className="grid min-w-0 gap-2">{text(field)}
      <Select name={field} defaultValue={stored ?? ''} {...invalid}>
        <option value="">{fallback}</option>
        {options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </Select></Label>
    {refusal.error && <p id={refusal.errorId} role="alert" className="text-sm text-destructive">{refusal.error}</p>}
  </div>;
}

/**
 * The gym's uploaded WOFF2 fonts as choices: the ones its brand uses (listed at once, so a select can show them) and
 * those its website design holds now. Without the design's answer only the chosen ones are offered.
 */
function useUploadedFonts(branding: GymBranding) {
  const [designed, setDesigned] = useState<readonly (readonly [string, string])[]>([]);
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const state = (await api.GET('/api/website/design', {})).data?.data;
        const assets = [state?.draft, state?.published, state?.previous].flatMap((design) => design?.assets ?? []);
        if (current) setDesigned(assets.filter((asset) => asset.contentType === 'font/woff2')
          .map((asset) => [asset.file.slice(0, asset.file.indexOf('.')), asset.name] as const));
      } catch { /* The bundled fonts stay on offer. */ }
    })();
    return () => { current = false; };
  }, []);
  const names = new Map([...designed, ...(branding.uploadedFonts ?? []).map((font) => [font.id, font.name] as const)]);
  return [...names].map(([id, name]) => [uploadedFontChoice(id), t('settings/settings:uploadedFont', { name })] as const);
}

export function BrandFields({ branding, invalid, errorOf, children, background }: {
  branding: GymBranding; invalid: Invalid; errorOf: (name: BrandField) => Refusal;
  /** The brand color's field, shown first. */
  children: ReactNode; background: ReactNode;
}) {
  const fonts = [...brandFonts.map((font) => [font, brandFontNames[font]] as const), ...useUploadedFonts(branding)];
  const title = text('brand');
  return <fieldset className="grid min-w-0 gap-4 border-y border-border py-4 sm:col-span-2 sm:grid-cols-2">
    <legend className="sr-only">{title}</legend>
    <div className="flex min-w-0 flex-wrap items-center gap-1 sm:col-span-2">
      <h3 className="text-base font-semibold">{title}</h3><HelpTip label={title}><p>{text('brandHelp')}</p><p>{text('brandColorsHelp')}</p></HelpTip>
      <p className="w-full text-sm text-muted-foreground">{text('brandSummary')}</p>
      <p className="w-full text-sm text-muted-foreground">{text('fontUploadHint')}</p>
    </div>
    {children}
    {colors.map((field) => <ColorChoice key={field} field={field} stored={branding[field]} invalid={invalid(field)} refusal={errorOf(field)}/>)}
    <Choice field="headingFont" stored={branding.headingFont} fallback={text('fontDefault')} options={fonts} invalid={invalid('headingFont')} refusal={errorOf('headingFont')}/>
    <Choice field="bodyFont" stored={branding.bodyFont} fallback={text('fontDefault')} options={fonts} invalid={invalid('bodyFont')} refusal={errorOf('bodyFont')}/>
    <Choice field="cornerRadius" stored={branding.cornerRadius} fallback={text('corners.default')}
      options={brandCorners.map((corner) => [corner, text('corners.' + corner)] as const)} invalid={invalid('cornerRadius')} refusal={errorOf('cornerRadius')}/>
    <Choice field="displayScheme" stored={branding.displayScheme} fallback={text('schemes.default')}
      options={brandSchemes.map((scheme) => [scheme, text('schemes.' + scheme)] as const)} invalid={invalid('displayScheme')} refusal={errorOf('displayScheme')}/>
    <div className="min-w-0 sm:col-span-2">{background}</div>
  </fieldset>;
}

/** The displays' background image, uploaded and removed at once, apart from the form's Save. */
export function DisplayBackground({ settings, save, disabled }: { settings: GymSettings; save: ReturnType<typeof useGymSettings>['save']; disabled: boolean }) {
  const [busy, setBusy] = useState(false), help = useId();
  const [message, setMessage] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null);
  const set = !!settings.branding.displayBackgroundKey;
  async function run(done: string, send: Parameters<typeof save>[0]) {
    const result = await save(send);
    if (result.status < 300) { setMessage({ kind: 'status', text: text(done) }); return; }
    // A 403 here is an install that refuses uploads (a demo sandbox).
    setMessage({ kind: 'alert', text: text(result.status === 409 ? 'conflictKept' : result.status === 400 ? 'imageInvalid' : result.status === 403 ? 'uploadsOff' : 'error') });
  }
  async function attempt(work: () => Promise<void>) {
    setBusy(true); setMessage(null);
    try { await work(); }
    catch (error) { setMessage({ kind: 'alert', text: text(error instanceof SaveTimeoutError ? 'timeout' : 'error') }); }
    finally { setBusy(false); }
  }
  const upload = (file: File) => attempt(async () => {
    let image: Awaited<ReturnType<typeof prepareImage>>;
    try { image = await prepareImage(file, 'photo', { size: 1920, maxBytes: maxDisplayBackgroundBytes }); }
    catch { setMessage({ kind: 'alert', text: text('imageInvalid') }); return; }
    await run('displayBackgroundSaved', (revision, signal) => api.POST('/api/settings/display-background', { body: { revision, ...image }, signal }));
  });
  return <div className="space-y-2">
    <p className="text-sm font-medium">{text('displayBackground')}</p>
    <p id={help} className="text-sm text-muted-foreground">{text(set ? 'displayBackgroundSet' : 'displayBackgroundHelp')}</p>
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
      <Label className="grid min-w-0 flex-1 gap-2">{text(set ? 'displayBackgroundReplace' : 'displayBackgroundUpload')}
        <Input type="file" accept="image/png,image/jpeg,image/webp" className="py-2" aria-describedby={help} disabled={busy || disabled}
          onChange={(event) => { const input = event.currentTarget, file = input.files?.[0]; if (file) void upload(file).finally(() => { input.value = ''; }); }}/></Label>
      {set && <Button type="button" variant="outline" disabled={busy || disabled} onClick={() => void attempt(() => run('displayBackgroundRemoved',
        (revision, signal) => api.DELETE('/api/settings/display-background', { body: { revision }, signal })))}>{text('displayBackgroundRemove')}</Button>}
    </div>
    <FormMessage message={message}/>
  </div>;
}
