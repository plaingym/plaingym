// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { PublicBranding, WaiverTemplate } from '@plaingym/shared/contracts';
import { formatMoney } from '../../core/money.js';
import { buildLabel, buildLabelItem } from '../../areas/health/build-label.js';
import { logoVersion } from '../short-hash.js';
import { currentFormattingLocale, currentLanguage } from '../../core/context-locale.js';
import { languageSwitcher, type LanguageChoice } from '../language.page.js';
import { hasPublicContact, type PublicContact } from './contact.js';
import { callingCode, internationalPrefixList, keepsInternationalPrefix, phoneCountryOptions } from '@plaingym/shared/phone-countries';
/** Native browser preview and a separate link also work without JavaScript. */
export function waiverDocumentView(template: WaiverTemplate, t: Translator, href = `/api/public/waivers/${template.id}/document?view=1`, preview = true) {
  if (!template.document) return h('div', { class: 'max-h-96 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-4', tabindex: 0, 'aria-label': template.name }, template.body);
  return h('div', { class: 'min-w-0 space-y-2' },
    preview ? h('iframe', { src: href, title: template.name, class: 'h-96 w-full rounded-lg border border-border', referrerpolicy: 'no-referrer' }) : null,
    h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: 'inline-flex min-h-11 items-center break-words underline' }, t('waivers/waivers:openDocument')),
    h('p', { class: 'text-sm' }, t('waivers/waivers:documentHelp')));
}

/** The public pages' own policy (`/trial`, `/drop-in`, `/join`): script, styles and images from the app only. */
export const publicPageDirectives = ["default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "img-src 'self'", "base-uri 'none'",
  "form-action 'self'", "frame-src 'self'", "frame-ancestors 'none'"];
export const buttonControl = 'inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-center font-semibold disabled:opacity-50 transition-colors motion-reduce:transition-none';
const buttonFocus = 'outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring dark:focus-visible:outline-teal-300';
export const button = `${buttonControl} ${buttonFocus} bg-primary px-4 py-3 text-primary-foreground hover:not-disabled:bg-primary/90 active:not-disabled:bg-primary/80`;
export const secondaryButton = `${buttonControl} ${buttonFocus} border border-border bg-background px-4 py-3 text-foreground hover:not-disabled:bg-muted active:not-disabled:bg-secondary`;
/** Shared with other server-rendered pages (the staff invitation): this file's classes are the ones the public stylesheet holds. */
export const inputClass = 'block min-h-11 w-full rounded-md border border-border bg-background px-3 py-2 text-base aria-invalid:border-2 aria-invalid:border-destructive';
export const checkboxClass = 'h-6 w-6 shrink-0 aria-invalid:outline-2 aria-invalid:outline-destructive';
export const panel = 'min-w-0 space-y-4 rounded-xl border border-border bg-card p-4 sm:p-6';
export const pageText = (t: Translator) => (key: string, values?: Record<string, string | number>) => t('public/pages:' + key, values);
/** A field's label saying it may be left empty: the sign-up forms mark only those, as most of their fields are required. */
export const optionalLabel = (t: Translator, label: string) => t('public/pages:optionalLabel', { label });
/** The classes of the message the page script puts under a wrong field; each form hands them to it as `data-error-class`. */
export const fieldErrorClass = 'break-words text-sm font-semibold text-destructive';
/** The classes of the line above a form's button: an error's look only while the page script marks it `data-refused`. */
export const feedbackClass = 'break-words data-[refused]:rounded-lg data-[refused]:border data-[refused]:border-destructive data-[refused]:p-3 data-[refused]:text-sm data-[refused]:font-semibold data-[refused]:text-destructive';
/** The messages the page scripts put under wrong fields, and the summary that names them. */
export const fieldMessages = (t: Translator) => ['fixFields', 'fieldRequired', 'fieldEmail', 'fieldDate', 'fieldBirthDate', 'fieldRange', 'fieldInvalid',
  'fieldConsent', 'fieldSignature', 'fieldImage', 'fieldGuardian'].map(key => h('span', { hidden: true, 'data-message': key }, t('public/pages:' + key)));
/** A stored two-letter country code as the country's name in the page's language; anything else stays as stored. */
const countryName = (country: string | undefined) => country && /^[A-Z]{2}$/.test(country)
  ? new Intl.DisplayNames([currentLanguage()], { type: 'region' }).of(country) : country;
export const addressLines = (address: PublicBranding['address'] = {}) => [address.line1, address.line2,
  [address.city, address.region, address.postalCode].filter(Boolean).join(', '), countryName(address.country)]
  .filter((line): line is string => !!line?.trim());
export const telephoneHref = (phone: string) => 'tel:' + phone.replace(/[^+\d]/g, '');
export const gymLogo = (key: string, name: string) => h('img', {
  src: '/public/pages/logo/' + logoVersion(key), alt: name, width: 64, height: 64,
  class: 'h-16 w-16 rounded-lg bg-white object-contain p-1',
});
/**
 * A closed-by-default native `details` styled like the web app's `Disclosure` (`docs/ui-guidelines.md`, U13): longer
 * explanation a visitor opens when they want it, without a page script. Never put an error, a charge or consent text in one.
 */
export function disclosure(summary: string, ...children: (ReturnType<typeof h> | null)[]) {
  return h('details', { class: 'group/disclosure min-w-0' },
    h('summary', { class: 'flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden' },
      h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
        class: 'shrink-0 -rotate-90 text-muted-foreground transition-transform motion-reduce:transition-none rtl:rotate-90 group-open/disclosure:rotate-0 rtl:group-open/disclosure:rotate-0' },
        h('path', { d: 'm6 9 6 6 6-6' })),
      summary),
    h('div', { class: 'min-w-0 space-y-2 pb-2 ps-6' }, ...children));
}
/**
 * Public contact details also remain available with the website turned off. A gym that published none gets no card: a
 * "Contact the gym" heading over nothing to contact helps no visitor. Signed links pass the phone and email only.
 */
export function contactBlock(gym: Pick<PublicBranding, 'address'> & PublicContact, t: Translator) {
  const text = pageText(t), lines = addressLines(gym.address);
  if (!lines.length && !gym.phone && !gym.email) return null;
  return h('section', { class: 'min-w-0 space-y-2 rounded-xl border border-border bg-card p-4 sm:p-6', 'aria-label': text('contactGym') },
    h('h2', { class: 'text-xl font-semibold' }, text('contactGym')),
    lines.length ? h('address', { class: 'not-italic break-words' }, ...lines.map(line => h('p', null, line))) : null,
    gym.phone ? h('p', null, h('a', { href: telephoneHref(gym.phone), class: 'inline-flex min-h-11 items-center break-all underline' }, gym.phone)) : null,
    gym.email ? h('p', null, h('a', { href: 'mailto:' + gym.email, class: 'inline-flex min-h-11 items-center break-all underline' }, gym.email)) : null);
}
/**
 * The key of a message that sends visitors to the gym: its own while the gym published a phone number or email address,
 * which the page shows; otherwise its `InPerson` wording, so no page says to contact the gym and then offers no way to.
 */
export const contactKey = (key: string, contact: PublicContact) => hasPublicContact(contact) ? key : key + 'InPerson';
/** Whether the request's gym has private lessons on, so its public pages' footer links `/privates`. */
export const privatesOn = (context: { readonly gym: { readonly enabledModules: ReadonlySet<string> } }) => context.gym.enabledModules.has('privates');
/**
 * Shared server-rendered shell for the gym's core public pages, in the request's language. The footer links `/privates`
 * only when `privates` says the gym has private lessons on (the request's enabled modules), as that page exists only
 * then, and shows the language switcher while `languages` gives its choices.
 */
export function publicLayout(input: { gym: PublicBranding; title: string; t: Translator; content: ReturnType<typeof h>; script?: boolean; noscriptRefreshSeconds?: number; privates?: boolean | undefined; languages?: readonly LanguageChoice[] | undefined }) {
  const text = pageText(input.t);
  const links = [['/join', 'join'], ['/trial', 'trial'], ['/drop-in', 'drop-in'], ...(input.privates ? [['/privates', 'privates']] : []),
    ['/portal', 'portal'], ['/source', 'source']];
  return '<!doctype html>' + h('html', { lang: currentLanguage(), class: 'theme-system' },
    h('head', null, h('meta', { charset: 'utf-8' }), h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('meta', { name: 'color-scheme', content: 'light dark' }),
      h('meta', { name: 'robots', content: 'noindex, nofollow' }), h('title', null, input.title + ' · ' + input.gym.name),
      h('link', { rel: 'stylesheet', href: '/public/pages/styles.css' }), h('link', { rel: 'stylesheet', href: '/public/pages/theme.css' }),
      input.noscriptRefreshSeconds ? h('noscript', null, h('meta', { 'http-equiv': 'refresh', content: String(input.noscriptRefreshSeconds) })) : null,
      input.script ? h('script', { src: '/public/pages/client.js', defer: true }) : null),
    h('body', { class: 'm-0 bg-background text-foreground' },
      h('main', { class: 'mx-auto w-full max-w-2xl space-y-6 px-4 py-6 sm:px-6 sm:py-10' },
        h('header', { class: 'space-y-2' }, input.gym.logoKey ? gymLogo(input.gym.logoKey, input.gym.name) : null,
          h('p', { class: 'break-words font-semibold' }, input.gym.name), h('h1', { class: 'text-2xl font-bold sm:text-3xl' }, input.title)),
        input.content, contactBlock(input.gym, input.t),
        h('footer', { class: 'flex flex-wrap gap-3' },
          ...links.map(([href, key]) =>
            h('a', { href, class: 'inline-flex min-h-11 items-center underline', rel: 'noreferrer' }, text(key!))), buildLabelItem(undefined, buildLabel(undefined, undefined, input.t), { visibleName: true }),
          languageSwitcher(input.languages, text('language')))))).toString();
}
/**
 * A country code choice beside the phone number. Works without script: the form handler (or the page script) joins
 * `+<calling code> <number>` unless the number starts with +, or replaces the chosen country's international prefix
 * with + (or keeps it as typed when its prefix carries a carrier code). `selected` (a redisplayed choice, possibly empty)
 * wins over the gym's country.
 */
export function phoneField(t: Translator, options: { label: string; country?: string | null | undefined; selected?: string; value?: string; mark?: FieldMark }) {
  const choices = phoneCountryOptions(currentLanguage());
  const selected = typeof options.selected === 'string' ? options.selected : callingCode(options.country) !== null ? options.country!.toUpperCase() : '';
  return h('div', { class: 'space-y-4' },
    h('div', { class: 'space-y-1' },
      h('label', { for: 'phoneCountry', class: 'block' }, optionalLabel(t, t('shell/phone:country'))),
      h('select', { id: 'phoneCountry', name: 'phoneCountry', class: inputClass },
        h('option', { value: '', selected: selected === '' }, t('shell/phone:choose')),
        ...choices.map(choice => h('option', {
          value: choice.value,
          'data-calling-code': choice.callingCode,
          'data-international-prefix': internationalPrefixList(choice.callingCode).join(' '),
          ...(keepsInternationalPrefix(choice.callingCode) ? { 'data-keep-prefix': 'true' } : {}),
          selected: choice.value === selected,
        }, choice.label)))),
    h('div', { class: 'space-y-1' },
      h('label', { for: 'phone', class: 'block' }, optionalLabel(t, options.label)),
      h('input', { id: 'phone', name: 'phone', type: 'tel', autocomplete: 'tel', maxlength: 95, 'data-label': options.label,
        ...(options.value !== undefined ? { value: options.value } : {}), ...options.mark?.attributes, class: inputClass }),
      options.mark?.note ?? null));
}
/** A field of a redisplayed form: the attributes that mark its input wrong, and the message that goes under it. */
export interface FieldMark { attributes: Readonly<Record<string, string>>; note: ReturnType<typeof h> | null }
/**
 * A refused native post, shown again: what was typed (no file, which a page can't keep) and the message key under each
 * field it names.
 */
export interface RefusedForm { values: Readonly<Record<string, string>>; problems: ReadonlyMap<string, string> }
/** What a field of a redisplayed form is given; `label` names it in the summary. */
type Redisplay = { values: RefusedForm['values']; mark: (name: string, label: string) => FieldMark };
const unmarked: FieldMark = { attributes: {}, note: null };
/** Whether a refused post's fields at position `i` were filled in for this document and version. */
const sameDocument = (values: RefusedForm['values'], template: WaiverTemplate, i: number) =>
  values[`waiver-${i}-template`] === template.id && values[`waiver-${i}-version`] === String(template.version);
export interface IntakePageInput {
  kind: 'trial' | 'drop-in'; gym: PublicBranding; t: Translator; templates?: WaiverTemplate[];
  dropInFee: { amountCents: number; currency: string; plusTax: boolean } | null;
  state?: 'received' | 'failed' | 'unavailable' | 'limited' | 'retry';
  /** Whether the gym has private lessons on, so the footer links `/privates`. */
  privates?: boolean;
  /** The language switcher's choices, while the gym allows it. */
  languages?: readonly LanguageChoice[] | undefined;
  /** A refused native post to show again, with a summary above the fields. */
  refused?: RefusedForm;
}
export function intakePage(input: IntakePageInput) {
  const text = pageText(input.t), title = text(input.state === 'received' ? 'received' : input.kind);
  // The fields are built before the summary, so it names the marked ones in the form's order.
  const marked: string[] = [];
  const redisplay: Redisplay | undefined = input.refused && { values: input.refused.values, mark: (name, label) => {
    const key = input.refused!.problems.get(name);
    if (!key) return unmarked;
    marked.push(label);
    return { attributes: { 'aria-invalid': 'true', 'aria-describedby': name + '-error' },
      note: h('p', { id: name + '-error', class: fieldErrorClass, 'data-field-error': name }, text(key)) };
  } };
  const field = (name: string, label: string, type = 'text', autocomplete = 'off', max = 200) => {
    const mark = redisplay?.mark(name, text(label)) ?? unmarked;
    return [h('label', { for: name, class: 'block space-y-1' }, text(label),
      h('input', { id: name, name, type, required: true, autocomplete, maxlength: max, 'data-label': text(label),
        ...(redisplay ? { value: redisplay.values[name] ?? '' } : {}), ...mark.attributes, class: inputClass })), mark.note];
  };
  const fee = input.kind === 'drop-in' ? h('p', { class: 'font-semibold' }, input.dropInFee
    ? text(input.dropInFee.plusTax ? 'feePlusTax' : 'fee', { amount: formatMoney(input.dropInFee.amountCents, input.dropInFee.currency, currentFormattingLocale()) }) : text(contactKey('feeUnknown', input.gym))) : null;
  const heading = (key: string) => h('h2', { class: 'text-xl font-semibold' }, text(key));
  const form = () => {
    const fields = [
      // The headings say whose name each block asks for: the person training, then whoever the gym answers.
      heading('participantHeading'),
      ...field('firstName', 'firstName', 'text', 'given-name'), ...field('lastName', 'lastName', 'text', 'family-name'),
      ...field('dateOfBirth', 'dateOfBirth', 'date', 'bday'),
      heading('contactHeading'), ...field('contactName', 'contactName', 'text', 'name'),
      ...field('email', 'email', 'email', 'email', 254),
      phoneField(input.t, { label: text('phone'), country: input.gym.address?.country,
        ...(redisplay ? { selected: redisplay.values.phoneCountry ?? '', value: redisplay.values.phone ?? '', mark: redisplay.mark('phone', text('phone')) } : {}) }),
      h('div', { hidden: true, 'aria-hidden': 'true' }, h('label', null, text('honeypot'), h('input', { name: 'honeypot', tabindex: -1, autocomplete: 'off' }))),
      ...(input.templates ?? []).map((template, i) => waiverForm(template, i, input.t, redisplay)),
    ];
    const changed = !!redisplay && (input.templates ?? []).some((template, i) => !sameDocument(redisplay.values, template, i));
    const summary = redisplay ? h('div', { role: 'alert', tabindex: -1, autofocus: true, class: 'space-y-2 break-words rounded-lg border border-destructive p-3', 'data-refused-summary': true },
      changed ? h('p', { class: fieldErrorClass }, text('documentsChanged')) : null,
      marked.length || !changed ? h('p', { class: fieldErrorClass }, marked.length ? text('fixFields') + ' ' + marked.join(', ') : text(contactKey('failed', input.gym))) : null,
      input.kind === 'drop-in' ? h('p', null, text('signatureAgain')) : null) : null;
    return h('form', { method: 'post', action: '/' + input.kind, enctype: input.kind === 'drop-in' ? 'multipart/form-data' : 'application/x-www-form-urlencoded',
      'data-public-form': input.kind, 'data-error-class': fieldErrorClass, class: panel },
      summary,
      h('p', null, text(input.kind === 'trial' ? 'trialHelp' : 'drop-inHelp')),
      ...fields,
      h('p', { id: 'feedback', role: 'status', 'aria-live': 'polite', class: feedbackClass }),
      h('button', { type: 'submit', class: button }, text('submit')),
      ...['failed', 'conflict', 'signatureRequired', 'signerRefused', 'guardianRequired', 'busy', 'retry', 'limited', 'intakeLimited'].map(key => h('span', { hidden: true, 'data-message': key },
        text(['failed', 'limited', 'intakeLimited'].includes(key) ? contactKey(key, input.gym) : key))),
      ...fieldMessages(input.t));
  };
  const outcome = input.state === 'received' ? 'receivedBody' : input.state === 'limited' ? 'intakeLimited' : input.state;
  const content = h('section', { class: 'space-y-4' }, fee,
    outcome ? h('section', { class: panel, role: 'status' }, h('p', null, text(outcome === 'receivedBody' || outcome === 'retry' ? outcome : contactKey(outcome, input.gym))))
      : form());
  return publicLayout({ gym: input.gym, title, t: input.t, content, script: !input.state, privates: input.privates, languages: input.languages });
}
/** One template's review and signature fields, as `/drop-in` shows them (also on `/privates`). */
export function waiverForm(template: WaiverTemplate, i: number, t: Translator, redisplay?: Redisplay) {
  const text = pageText(t), prefix = 'waiver-' + i;
  const named = (key: string) => template.name + ': ' + text(key);
  // Typed values and their messages return only to the document they were typed for.
  const same = redisplay && sameDocument(redisplay.values, template, i) ? redisplay : undefined;
  const typed = (part: string) => same?.values[prefix + '-' + part];
  const mark = (part: string, key: string) => same?.mark(prefix + '-' + part, named(key)) ?? unmarked;
  const kind = mark('kind', 'signerKind'), name = mark('name', 'signerName'), relationship = mark('relationship', 'relationship'),
    image = mark('image', 'signature'), consent = mark('consent', 'consent');
  return h('fieldset', { class: panel, 'data-waiver': true, 'data-template': template.id, 'data-version': template.version },
    h('legend', { class: 'text-lg font-semibold' }, template.name),
    h('input', { type: 'hidden', name: prefix + '-template', value: template.id }),
    h('input', { type: 'hidden', name: prefix + '-version', value: template.version }),
    h('p', null, text('version', { version: template.version })),
    waiverDocumentView(template, t),
    h('p', null, text('guardianHelp')),
    h('label', { for: prefix + '-kind', class: 'block space-y-1' }, text('signerKind'),
      h('select', { id: prefix + '-kind', name: prefix + '-kind', 'data-label': named('signerKind'), ...kind.attributes, class: inputClass },
        h('option', { value: 'self' }, text('self')), h('option', { value: 'guardian', selected: typed('kind') === 'guardian' }, text('guardian')))), kind.note,
    h('label', { for: prefix + '-name', class: 'block space-y-1' }, text('signerName'), h('input',{ id: prefix + '-name', name: prefix + '-name', required: true, maxlength: 200, 'data-label': named('signerName'),
      ...(redisplay ? { value: typed('name') ?? '' } : {}), ...name.attributes, class: inputClass })), name.note,
    h('label', { for: prefix + '-relationship', class: 'block space-y-1' }, text('relationship'), h('input', { id: prefix + '-relationship', name: prefix + '-relationship', maxlength: 100, 'data-label': named('relationship'),
      ...(redisplay ? { value: typed('relationship') ?? '' } : {}), ...relationship.attributes, class: inputClass })), relationship.note,
    h('p', { id: prefix + '-signature' }, text('signature')), h('p', { id: prefix + '-help' }, text('signatureHelp')),
    h('canvas', { width: 900, height: 300, class: 'block h-40 w-full touch-none rounded-lg border border-border bg-white', 'aria-labelledby': prefix + '-signature', 'aria-describedby': prefix + '-help' }),
    h('button', { type: 'button', class: secondaryButton, 'data-clear-signature': true }, text('clear')),
    h('label', { for: prefix + '-image', class: 'block space-y-1' }, text('signatureFile'), h('input',{ id: prefix + '-image', name: prefix + '-image', type: 'file', accept: 'image/png', 'data-label': named('signature'), ...image.attributes, class: inputClass })),
    image.note ?? (redisplay ? h('p', { class: 'text-sm font-semibold' }, text('signatureAgain')) : null),
    h('label', { class: 'flex min-h-11 items-center gap-3' }, h('input', { type: 'checkbox', name: prefix + '-consent', required: true, checked: typed('consent') === 'on', 'data-label': named('consent'), ...consent.attributes, class: checkboxClass }), h('span', null, text('consent'))), consent.note);
}

const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
function luminance(channels: number[]) {
  const [red, green, blue] = channels.map(channel => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return red! * 0.2126 + green! * 0.7152 + blue! * 0.0722;
}
// Match background and card in apps/web/src/app/styles.css. The lighter surface sets the minimum.
const darkSurface = Math.max(luminance(rgb('#0c1514')), luminance(rgb('#111d1c')));
const darkTextMinimum = 4.5 * (darkSurface + 0.05) - 0.05;
// A color that has to be lightened goes as far as the app's own dark primary: at the text minimum its button looks disabled.
const darkLiftedMinimum = 7 * (darkSurface + 0.05) - 0.05;
const lightAccentMaximum = (luminance(rgb('#ffffff')) + 0.05) / 3 - 0.05;
/**
 * `color` brightened by `step`: every channel scaled up together, which keeps the hue and saturation, then, once the
 * strongest is full, mixed with white. Mixing with white from the start would grey a dark color.
 */
function brightened(color: number[], step: number) {
  const peak = Math.max(...color), room = peak ? 255 - peak : 0;
  const white = Math.max(0, step - room) / 255;
  return color.map(channel => {
    const scaled = peak ? channel * (peak + Math.min(step, room)) / peak : 0;
    return Math.round(scaled + (255 - scaled) * white);
  });
}
const hexColor = (channels: number[]) =>
  '#' + channels.map(channel => channel.toString(16).padStart(2, '0')).join('');
const colorTokens = (color: string, brightness: number) =>
  `--color-primary:${color};--color-primary-foreground:${brightness > 0.179 ? '#000000' : '#ffffff'}`;

/** Strict external stylesheet: only validated color tokens can enter CSS. */
export function themeCss(primary: string | null) {
  if (!primary || !/^#[0-9a-f]{6}$/i.test(primary)) return '';
  const original = rgb(primary), originalLuminance = luminance(original);
  let light = originalLuminance, lightPrimary = primary;
  // Check the rounded sRGB channels that the browser will actually render.
  for (let step = 1; light > lightAccentMaximum; step++) {
    const mixed = original.map(channel => Math.round(channel * (255 - step) / 255));
    light = luminance(mixed);
    lightPrimary = hexColor(mixed);
  }
  let dark = originalLuminance, darkPrimary = primary;
  const darkTarget = originalLuminance < darkTextMinimum ? darkLiftedMinimum : darkTextMinimum;
  for (let step = 1; dark < darkTarget; step++) {
    const lifted = brightened(original, step);
    dark = luminance(lifted);
    darkPrimary = hexColor(lifted);
  }
  const darkTokens = colorTokens(darkPrimary, dark);
  return `:root{${colorTokens(lightPrimary, light)}}@media screen{.dark{${darkTokens}}}@media screen and (prefers-color-scheme: dark){.theme-system{${darkTokens}}}`;
}
