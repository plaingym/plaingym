// SPDX-License-Identifier: AGPL-3.0-only
import { phoneScript, refusalScript } from './browser.js';
import { joinPollIntervalMs, joinPollLimit } from './join.browser.js';
import { timeClasses } from './privates.page.js';

/**
 * Plain browser JavaScript for `/privates`, independent of server bundler helpers. No hydration. The confirming page
 * polls `/privates/return` as `/join/return`'s does. The booking page loads the open times of the chosen lesson and day,
 * takes drawn or chosen signatures and their signers through the drop-in waiver review (`POST /drop-in/signatures`), and books.
 */
export const privatesBrowserScript = String.raw`// SPDX-License-Identifier: AGPL-3.0-only
(() => {
  if (document.querySelector('[data-privates-confirming]')) {
    let polls = 0;
    const poll = async () => {
      polls += 1;
      try {
        const response = await fetch('/privates/return', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'text/html' } });
        if (response.ok && !response.redirected && !(await response.text()).includes('data-privates-confirming')) { window.location.reload(); return; }
      } catch { /* a dropped request is just another wait */ }
      if (polls < ${joinPollLimit}) { setTimeout(poll, ${joinPollIntervalMs}); return; }
      document.querySelector('[data-privates-stalled]')?.removeAttribute('hidden');
    };
    setTimeout(poll, ${joinPollIntervalMs});
    return;
  }
  const form = document.querySelector('[data-privates-form]');
  if (!form) return;
  const feedback = document.getElementById('feedback'), times = document.getElementById('times');
  const lessonType = document.getElementById('lessonType'), date = document.getElementById('date');
  const submit = form.querySelector('[data-privates-submit]');
  const message = key => document.querySelector('[data-message="' + key + '"]')?.textContent || '';
  const classes = ${JSON.stringify(timeClasses)};
  const timeLabel = new Intl.DateTimeFormat(form.dataset.locale || 'en', { timeStyle: 'short', timeZone: form.dataset.timezone });
  submit.removeAttribute('hidden'); submit.disabled = false;
  const say = (parent, key) => { const p = document.createElement('p'); p.textContent = message(key); parent.replaceChildren(p); };
  let loading = 0;
  async function loadTimes() {
    const current = ++loading;
    if (!lessonType.value || !date.value) { say(times, 'chooseDate'); return; }
    say(times, 'loadingTimes');
    try {
      const query = new URLSearchParams({ lessonTypeId: lessonType.value, from: date.value, to: date.value });
      const response = await fetch('/api/public/privates/open-times?' + query, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('timesFailed');
      const open = (await response.json()).data;
      if (current !== loading) return;
      if (!open.length) { say(times, 'noTimes'); return; }
      times.replaceChildren(...open.map(time => {
        const group = document.createElement('div'), heading = document.createElement('p');
        group.className = classes.group; group.setAttribute('role', 'group');
        heading.className = classes.heading; heading.textContent = timeLabel.format(new Date(time.startsAt));
        heading.id = 'time-' + time.startsAt.replace(/[^0-9]/g, ''); group.setAttribute('aria-labelledby', heading.id);
        group.append(heading, ...time.instructors.map(instructor => {
          const label = document.createElement('label'), input = document.createElement('input'), text = document.createElement('span');
          label.className = classes.choice; input.className = classes.radio; text.className = classes.label;
          input.type = 'radio'; input.name = 'slot'; input.required = true; input.value = time.startsAt + '|' + instructor.instructorId;
          text.textContent = instructor.displayName + ' · ' + instructor.price;
          label.append(input, text);
          return label;
        }));
        return group;
      }));
    } catch { if (current === loading) say(times, 'timesFailed'); }
  }
  lessonType.addEventListener('change', loadTimes); date.addEventListener('change', loadTimes);
  loadTimes();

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
  // A version 4 UUID from the browser's random source, also where randomUUID needs a secure page.
  const newId = () => {
    const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const hex = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  };
  let cached, request;
  ${refusalScript}
  ${phoneScript}
  const reasons = { time_taken: 'timeTaken', time_unavailable: 'timeUnavailable', members_only: 'membersOnly', waivers_required: 'waiversRequired',
    payment_mode: 'paymentMode', checkout_unavailable: 'checkoutUnavailable' };
  async function post(path, body) {
    const response = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (response.ok) return response.json();
    if (response.status === 409 || response.status === 503) {
      const reason = (await response.clone().json().catch(() => null))?.error?.details?.reason?.[0];
      if (reasons[reason]) throw new Error(reasons[reason]);
    }
    throw new Error(await refusal(response));
  }
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!form.reportValidity()) return;
    if (submit.disabled) return;
    submit.disabled = true; feedback.textContent = message('busy');
    try {
      const fields = new FormData(form), value = name => String(fields.get(name) || '');
      const [startsAt, instructorId] = value('slot').split('|');
      if (!startsAt || !instructorId) throw new Error('chooseTime');
      const phone = formPhone(form, fields);
      const common = { contact: { name: value('contactName'), email: value('email'), ...(phone ? { phone } : {}) },
        member: { firstName: value('firstName'), lastName: value('lastName'), dateOfBirth: value('dateOfBirth') } };
      const booking = { ...common, lessonTypeId: value('lessonTypeId'), instructorId, startsAt, pay: value('pay'), website: value('website') };
      const waiverFields = [...form.querySelectorAll('[data-waiver]')];
      if (waiverFields.length) {
        const signatures = await Promise.all(waiverFields.map(async (waiver, i) => {
          const file = fields.get('waiver-' + i + '-image');
          const pngBase64 = file instanceof File && file.size ? await readImage(file) : images.get(waiver.querySelector('canvas'))();
          if (!pngBase64) throw new Error('signatureRequired');
          return { templateId: waiver.dataset.template, templateVersion: Number(waiver.dataset.version), pngBase64 };
        }));
        const signers = waiverFields.map((_waiver, i) => value('waiver-' + i + '-kind') === 'guardian'
          ? { kind: 'guardian', name: value('waiver-' + i + '-name'), relationship: value('waiver-' + i + '-relationship') }
          : { kind: 'self', name: value('waiver-' + i + '-name') });
        // A blank name or guardian relationship would be refused by the contract with the generic message: name the
        // signer fields instead, before anything is posted.
        if (signers.some(signer => !signer.name.trim() || (signer.kind === 'guardian' && !signer.relationship.trim()))) throw new Error('signerRefused');
        // The signers go with the admission so a refused one leaves nothing behind; the key leaves them out, so
        // correcting only a signer reuses the admission already made.
        const admission = { ...common, honeypot: value('website'), signatures }, key = JSON.stringify(admission);
        if (cached?.key !== key) cached = { key, data: (await post('/drop-in/signatures', { ...admission, signers })).data };
        booking.waivers = cached.data.map((image, i) => ({ ...image, signer: signers[i], consent: true }));
      }
      // The same details keep their request ID, so a retry returns the first booking; a change is a new request.
      const key = JSON.stringify(booking);
      if (request?.key !== key) request = { key, id: newId() };
      const result = (await post('/api/public/privates/bookings', { requestId: request.id, ...booking })).data;
      window.location.assign(result.checkoutUrl || '/privates/return');
    } catch (error) {
      const key = error instanceof Error ? error.message : 'failed';
      feedback.textContent = message(key) || message('failed');
      if (key === 'conflict') cached = undefined;
      // A Checkout that couldn't start released the hold, so a retry is a new booking, not a replay of the released one.
      if (key === 'checkoutUnavailable') request = undefined;
      if (key === 'timeTaken' || key === 'timeUnavailable') loadTimes();
    } finally { submit.disabled = false; }
  });
})();`;
