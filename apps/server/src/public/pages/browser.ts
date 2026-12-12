// SPDX-License-Identifier: AGPL-3.0-only
import { languagePacks } from '@plaingym/shared';
import { publicCopyScript } from '../../demo/copy.page.js';
import { waiverValidation } from '../../areas/waivers/messages.js';
import { withLocale } from '../../core/context-locale.js';
/** One refusal as the server may word it: in any listed language, the request's own. */
const inEveryLanguage = (key: 'signerDetails' | 'guardian') => languagePacks.map(pack =>
  withLocale({ language: pack.tag, formattingLocale: pack.tag }, () => waiverValidation(key)));
/** The 400 messages of a refused waiver signer, by the message key that names the signer fields for them. */
export const signerRefusals = { signerRefused: ['Invalid signer', ...inEveryLanguage('signerDetails')], guardianRequired: inEveryLanguage('guardian') };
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
 * Field messages for the join, drop-in, trial and private lesson scripts, which declare `form`, `feedback`, `message`
 * and `images` (each signature pad's drawn image). It turns off the browser's own bubbles, which stand while the script
 * doesn't run; `checkFields` marks every field the browser can tell is wrong, and a refused post that names fields in
 * `details` marks those. A marked field keeps what was typed, gets `aria-invalid` and a message named by its
 * `aria-describedby`, and the first takes focus; editing it clears its mark.
 */
export const fieldScript = String.raw`
  form.noValidate = true;
  // The line above the button looks like an error only for a refusal: a progress message or an empty line doesn't.
  const announce = (text, refusal) => { feedback.textContent = text; feedback.toggleAttribute('data-refused', !!refusal && !!text); };
  const controls = () => [...form.querySelectorAll('input, select, textarea')];
  const named = name => controls().filter(element => element.name === name && element.type !== 'hidden');
  // The server's own email rule (a test holds the two together): stricter than the browser's, which accepts name@host.
  const emailRule = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/;
  // A relationship is asked for only while its signer is a parent or guardian.
  const neededByGuardian = element => {
    const found = /^(waiver-[\d-]+)-relationship$/.exec(element.name);
    return !!found && named(found[1] + '-kind')[0]?.value === 'guardian';
  };
  function problemOf(element) {
    if (element.disabled || ['hidden', 'submit', 'button'].includes(element.type) || element.closest('[hidden]')) return null;
    if (element.type === 'checkbox') return element.required && !element.checked ? 'fieldConsent' : null;
    if (element.type === 'radio') return element.required && !named(element.name).some(choice => choice.checked) ? 'chooseTime' : null;
    if (element.type === 'file') {
      const file = element.files?.[0];
      if (file) return file.type !== 'image/png' || file.size > 256 * 1024 ? 'fieldImage' : null;
      return images.get(element.closest('[data-waiver]')?.querySelector('canvas'))?.() ? null : 'fieldSignature';
    }
    if (element.validity?.badInput) return element.type === 'date' ? 'fieldDate' : 'fieldInvalid';
    if (!element.value.trim()) return element.required || neededByGuardian(element) ? 'fieldRequired' : null;
    if (element.type === 'email' && !emailRule.test(element.value)) return 'fieldEmail';
    if (element.validity && !element.validity.valid) return element.validity.rangeUnderflow || element.validity.rangeOverflow ? 'fieldRange' : 'fieldInvalid';
    return null;
  }
  const marks = new Map();
  function unmark(name) {
    const mark = marks.get(name);
    if (!mark) return;
    mark.note.remove();
    for (const [element, described] of mark.fields) {
      element.removeAttribute('aria-invalid');
      if (described === null) element.removeAttribute('aria-describedby');
      else element.setAttribute('aria-describedby', described);
    }
    marks.delete(name);
  }
  function mark(name, key) {
    const fields = named(name), note = document.createElement('p');
    note.id = name + '-error'; note.className = form.getAttribute('data-error-class') || ''; note.textContent = message(key);
    // Under the field and its label; under the whole group for a choice of times.
    if (fields[0].type === 'radio') fields[0].closest('fieldset').append(note);
    else (fields[0].closest('label') || fields[0]).after(note);
    marks.set(name, { note, fields: fields.map(element => {
      const described = element.getAttribute('aria-describedby');
      element.setAttribute('aria-invalid', 'true');
      element.setAttribute('aria-describedby', described ? described + ' ' + note.id : note.id);
      return [element, described];
    }) });
  }
  // Marks the named fields in the form's order and moves to the first. The summary is the message of 'summary', or else
  // names the marked fields. False when none of them is on this form.
  function markFields(problems, summary) {
    for (const name of [...marks.keys()]) unmark(name);
    const names = [...new Set(controls().map(element => element.name))].filter(name => problems.has(name) && named(name).length);
    if (!names.length) return false;
    for (const name of names) mark(name, problems.get(name));
    const labels = names.map(name => named(name)[0]).map(element => element.dataset.label || element.closest('fieldset')?.dataset.label);
    announce((summary && message(summary)) || message('fixFields') + ' ' + [...new Set(labels.filter(Boolean))].join(', '), true);
    named(names[0])[0].focus();
    return true;
  }
  function checkFields() {
    const problems = new Map();
    for (const element of controls()) {
      const key = problemOf(element);
      if (key && !problems.has(element.name)) problems.set(element.name, key);
    }
    return !markFields(problems);
  }
  // The form field a refusal's details name, from its path in the request body.
  function fieldName(path) {
    if (path === 'contact.name') return 'contactName';
    if (path === 'contact.email' || path === 'contact.phone') return path.slice(8);
    if (path === 'code') return path;
    const person = /^(?:members\.(\d+)\.)?member\.(firstName|lastName|dateOfBirth)$/.exec(path);
    if (person) return (person[1] === undefined ? '' : 'member-' + person[1] + '-') + person[2];
    const signer = /^(?:members\.(\d+)\.)?(?:signers\.(\d+)|(?:signatures|waivers)\.(\d+)\.signer)(?:\.(name|relationship))?$/.exec(path);
    return signer ? 'waiver-' + (signer[1] === undefined ? '' : signer[1] + '-') + (signer[2] ?? signer[3]) + '-' + (signer[4] || 'kind') : '';
  }
  // The problems a 400's details name on this form, by field name. A signer named as a whole needs a parent or guardian.
  async function refusedFields(response) {
    const problems = new Map();
    if (response.status !== 400) return problems;
    const details = (await response.clone().json().catch(() => null))?.error?.details;
    for (const path of details?.fields ?? []) {
      const name = fieldName(String(path)), element = name && named(name)[0];
      if (!element) continue;
      problems.set(name, name.endsWith('-kind') ? 'fieldGuardian' : problemOf(element)
        || (element.type === 'email' ? 'fieldEmail' : element.name.endsWith('dateOfBirth') ? 'fieldBirthDate' : 'fieldInvalid'));
    }
    const reason = details?.reason ?? [];
    if (reason.includes('sms_phone_required') && named('phone').length) problems.set('phone', 'smsPhoneRequired');
    if (reason.includes('code_refused') && named('code').length) problems.set('code', 'codeRefused');
    return problems;
  }
  const refused = async (key, response) => Object.assign(new Error(key), { fields: await refusedFields(response) });
  // Shows a failed submission: the fields it names, and the summary; a generic failure that names fields lists them.
  function showFailure(error) {
    const key = error instanceof Error ? error.message : 'failed';
    if (!(error?.fields && markFields(error.fields, key === 'failed' ? undefined : key))) announce(message(key) || message('failed'), true);
    return key;
  }
  function edited(event) {
    const name = event.target?.name;
    if (!name) return;
    unmark(name);
    if (name.endsWith('-kind')) unmark(name.slice(0, -4) + 'relationship');
  }
  form.addEventListener('input', edited); form.addEventListener('change', edited);
  // Drawing a signature answers the mark on the same document's signature file.
  form.addEventListener('pointerdown', event => {
    const file = event.target?.tagName === 'CANVAS' ? event.target.closest('[data-waiver]')?.querySelector('input[type=file]') : null;
    if (file) unmark(file.name);
  });`;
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
    canvas.addEventListener('pointerdown', e => { announce(''); drawing = true; canvas.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...point(e)); });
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
  ${fieldScript}
  // A refused native post comes back marked: take its messages over, so editing a field removes them.
  for (const note of form.querySelectorAll('[data-field-error]')) {
    const name = note.getAttribute('data-field-error');
    marks.set(name, { note, fields: named(name).map(element => [element, null]) });
  }
  async function post(path, body) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw await refused(await refusal(response), response);
    return response.json();
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = form.querySelector('button[type=submit]');
    if (submit.disabled) return;
    form.querySelector('[data-refused-summary]')?.remove();
    if (!checkFields()) return;
    submit.disabled = true; announce(message('busy'));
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
        // The signers go with the admission so a refused one leaves nothing behind; the key leaves them out, so
        // correcting only a signer reuses the admission already made.
        const key = JSON.stringify({ ...common, signatures });
        if (cached?.key !== key) cached = { key, data: (await post('/drop-in/signatures', { ...common, signatures, signers })).data };
        await post('/api/public/drop-in', { ...common, waivers: cached.data.map((image, i) => ({ ...image,
          signer: signers[i], consent: true })) });
      }
      window.location.assign('/' + form.dataset.publicForm + '/received');
    } catch (error) {
      if (showFailure(error) === 'conflict') cached = undefined;
    } finally { submit.disabled = false; }
  });
})();`;
