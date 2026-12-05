// SPDX-License-Identifier: AGPL-3.0-only
import { languagePacks } from '@plaingym/shared';
import { publicCopyScript } from '../../demo/copy.page.js';
import { waiverValidation } from '../../areas/waivers/messages.js';
import { withLocale } from '../../core/context-locale.js';
/** One refusal as the server may word it: in any listed language, the request's own. */
const inEveryLanguage = (key: 'signerDetails' | 'guardian') => languagePacks.map(pack =>
  withLocale({ language: pack.tag, formattingLocale: pack.tag }, () => waiverValidation(key)));
/** The 400 messages of a refused waiver signer, by the message key that names the signer fields for them. */
const signerRefusals = { signerRefused: ['Invalid signer', ...inEveryLanguage('signerDetails')], guardianRequired: inEveryLanguage('guardian') };
/**
 * The message key for a refused public form post, shared by the join, drop-in and private lesson scripts. A 400 for a
 * refused signer, by its message, maps to `signerRefused` or `guardianRequired` (a page without a span for them shows
 * `failed`); any other 400 is `failed`. A 429 is worth retrying at once only for a momentarily full queue (the busy
 * reason, `core/errors.ts`); any other is a limit for now.
 */
export const refusalScript = publicCopyScript + String.raw`
  async function refusal(response) {
    if (await demoCopyPrompt(response)) return 'failed';
    if (response.status === 400) {
      const said = (await response.clone().json().catch(() => null))?.error?.message;
      for (const [key, texts] of Object.entries(${JSON.stringify(signerRefusals)})) if (texts.includes(said)) return key;
      return 'failed';
    }
    if (response.status === 409) return 'conflict';
    if (response.status !== 429) return 'failed';
    const reason = (await response.json().catch(() => null))?.error?.details?.reason;
    if (Array.isArray(reason) && reason.includes('intake_ceiling')) return 'intakeLimited';
    return Array.isArray(reason) && reason.includes('busy') ? 'retry' : 'limited';
  }`;
/**
 * The browser twin of `joinPhone` (`@plaingym/shared/phone-countries`): `+<calling code> <number>` unless the number starts
 * with +, no country is chosen, or the number starts with one of the chosen country's international prefixes, which is
 * replaced with + (or kept as typed when `data-keep-prefix` is `true`).
 */
export const phoneScript = String.raw`
  function formPhone(form, fields) {
    const number = String(fields.get('phone') || '').trim();
    const option = form.querySelector('select[name=phoneCountry]')?.selectedOptions[0];
    const code = option ? option.getAttribute('data-calling-code') : null;
    if (!number) return '';
    if (number.startsWith('+') || !code) return number;
    const prefixes = (option.getAttribute('data-international-prefix') || '').split(' ').filter(Boolean);
    if (!prefixes.length) prefixes.push('00');
    const digits = number.replace(/[\s\-.()]/g, '');
    let prefix = '';
    for (const candidate of prefixes) {
      if (digits.startsWith(candidate) && candidate.length > prefix.length) prefix = candidate;
    }
    if (!prefix) return '+' + code + ' ' + number;
    if (option.getAttribute('data-keep-prefix') === 'true') return number;
    let index = 0, matched = 0, openedBeforePrefix = false;
    while (index < number.length && matched < prefix.length) {
      const ch = number[index];
      if (/[\s\-.()]/.test(ch)) {
        if (matched === 0 && ch === '(') openedBeforePrefix = true;
        index += 1;
      } else {
        matched += 1;
        index += 1;
      }
    }
    if (openedBeforePrefix && number[index] === ')') index += 1;
    while (index < number.length && /[\s\-.]/.test(number[index])) index += 1;
    let rest = number.slice(index).replace(/^\+\s*/, '');
    if (rest.startsWith('(')) {
      const close = rest.indexOf(')');
      if (close !== -1) rest = (rest.slice(1, close) + rest.slice(close + 1)).replace(/^\s*\+\s*/, '');
    }
    const open = rest.indexOf('('), close = rest.indexOf(')');
    if ((close !== -1 && (open === -1 || close < open)) || rest.split('(').length !== rest.split(')').length) return number;
    return rest && !rest.startsWith('0') ? '+' + rest : number;
  }`;
/** Plain browser JavaScript stays independent of server bundler helpers. No hydration. */
export const publicBrowserScript = String.raw`// SPDX-License-Identifier: AGPL-3.0-only
(() => {
  const form = document.querySelector('[data-public-form]');
  if (!form) return;
  const feedback = document.getElementById('feedback');
  const message = key => document.querySelector('[data-message="' + key + '"]')?.textContent || '';
  const images = new Map();
  for (const canvas of form.querySelectorAll('canvas')) {
    const ctx = canvas.getContext('2d');
    let drawing = false, ink = false;
    const clear = () => { ctx.fillStyle = 'white'; ctx.fillRect(0, 0, canvas.width, canvas.height); ink = false; };
    clear(); ctx.strokeStyle = '#111111'; ctx.lineWidth = 4; ctx.lineCap = 'round';
    const point = e => { const b = canvas.getBoundingClientRect(); return [(e.clientX - b.left) * canvas.width / b.width, (e.clientY - b.top) * canvas.height / b.height]; };
    canvas.addEventListener('pointerdown', e => { feedback.textContent = ''; drawing = true; canvas.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...point(e)); });
    canvas.addEventListener('pointermove', e => { if (!drawing) return; ctx.lineTo(...point(e)); ctx.stroke(); ink = true; });
    for (const event of ['pointerup', 'pointercancel']) canvas.addEventListener(event, () => { drawing = false; });
    canvas.closest('fieldset').querySelector('[data-clear-signature]').addEventListener('click', clear);
    images.set(canvas, () => ink ? canvas.toDataURL('image/png').split(',')[1] : null);
  }
  const readImage = file => new Promise((resolve, reject) => {
    if (file.type !== 'image/png' || file.size > 256 * 1024) { reject(new Error('signatureRequired')); return; }
    const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(new Error('failed')); reader.readAsDataURL(file);
  });
  let cached;
  ${refusalScript}
  ${phoneScript}
  async function post(path, body) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(await refusal(response));
    return response.json();
  }
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!form.reportValidity()) return;
    const submit = form.querySelector('button[type=submit]');
    if (submit.disabled) return;
    submit.disabled = true; feedback.textContent = message('busy');
    try {
      const fields = new FormData(form), value = name => String(fields.get(name) || '');
      const phone = formPhone(form, fields);
      const common = { contact: { name: value('contactName'), email: value('email'), ...(phone ? { phone } : {}) },
        member: { firstName: value('firstName'), lastName: value('lastName'), dateOfBirth: value('dateOfBirth') }, honeypot: value('honeypot') };
      if (form.dataset.publicForm === 'trial') await post('/api/public/trial', common);
      else {
        const waivers = [...form.querySelectorAll('[data-waiver]')];
        const signatures = await Promise.all(waivers.map(async (waiver, i) => {
          const file = fields.get('waiver-' + i + '-image');
          const pngBase64 = file instanceof File && file.size ? await readImage(file) : images.get(waiver.querySelector('canvas'))();
          if (!pngBase64) throw new Error('signatureRequired');
          return { templateId: waiver.dataset.template, templateVersion: Number(waiver.dataset.version), pngBase64 };
        }));
        const signers = waivers.map((_waiver, i) => value('waiver-' + i + '-kind') === 'guardian'
          ? { kind: 'guardian', name: value('waiver-' + i + '-name'), relationship: value('waiver-' + i + '-relationship') }
          : { kind: 'self', name: value('waiver-' + i + '-name') });
        // A blank name or guardian relationship would be refused by the contract with the generic message: name the
        // signer fields instead, before anything is posted.
        if (signers.some(signer => !signer.name.trim() || (signer.kind === 'guardian' && !signer.relationship.trim()))) throw new Error('signerRefused');
        // The signers go with the admission so a refused one leaves nothing behind; the key leaves them out, so
        // correcting only a signer reuses the admission already made.
        const key = JSON.stringify({ ...common, signatures });
        if (cached?.key !== key) cached = { key, data: (await post('/drop-in/signatures', { ...common, signatures, signers })).data };
        await post('/api/public/drop-in', { ...common, waivers: cached.data.map((image, i) => ({ ...image,
          signer: signers[i], consent: true })) });
      }
      window.location.assign('/' + form.dataset.publicForm + '/received');
    } catch (error) {
      feedback.textContent = message(error instanceof Error ? error.message : 'failed') || message('failed');
      if (error instanceof Error && error.message === 'conflict') cached = undefined;
    } finally { submit.disabled = false; }
  });
})();`;
