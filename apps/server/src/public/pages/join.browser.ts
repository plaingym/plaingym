// SPDX-License-Identifier: AGPL-3.0-only
import { joinBodyBytes } from './join.service.js';
import { phoneScript, refusalScript } from './browser.js';

export const joinPollIntervalMs = 2000;
export const joinPollLimit = 45;

/** Plain browser JavaScript, independent of server bundler helpers. No hydration: without it the native form posts files. */
export const joinBrowserScript = String.raw`// SPDX-License-Identifier: AGPL-3.0-only
(() => {
  // The confirming page: ask for /join/return about every 2 s and reload once it no longer says it is confirming. The reload
  // (not the polled body) renders the result, so the page never trusts what the poll returns. It gives up after about 90 s.
  if (document.querySelector('[data-join-confirming]')) {
    let polls = 0;
    const poll = async () => {
      polls += 1;
      try {
        const response = await fetch('/join/return', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'text/html' } });
        // A redirect (or any answer that is not this page) is not a settled join; only the page's own marker going away is.
        if (response.ok && !response.redirected && !(await response.text()).includes('data-join-confirming')) { window.location.reload(); return; }
      } catch { /* a dropped request is just another wait */ }
      if (polls < ${joinPollLimit}) { setTimeout(poll, ${joinPollIntervalMs}); return; }
      document.querySelector('[data-join-progress]')?.setAttribute('hidden', '');
      document.querySelector('[data-join-stalled]')?.removeAttribute('hidden');
    };
    setTimeout(poll, ${joinPollIntervalMs});
    return;
  }
  const form = document.querySelector('[data-join-form]');
  if (!form) return;
  // One person's first name, last name and signer names start from the contact name as editable defaults. The split
  // takes the first word as the first name and the rest as the last name; a single word fills only the first name.
  // The signer name always takes the whole contact name, since the contact signs for themselves or as parent or
  // guardian. A field the visitor typed in or cleared, and one the server filled on a re-render, is never overwritten.
  if (form.querySelectorAll('[data-member]').length === 1) {
    const targets = [...form.elements].filter(element => element.name === 'member-0-firstName'
      || element.name === 'member-0-lastName' || /^waiver-0-\d+-name$/.test(element.name))
      .map(element => ({ element, initial: element.value, written: '', typed: false }));
    for (const target of targets) target.element.addEventListener('input', () => { target.typed = true; });
    // Fill only a field the script itself last wrote and that started empty, so autofill and server values stay.
    const write = (target, value) => {
      if (!target || target.typed || target.initial !== '' || target.element.value !== target.written) return;
      target.element.value = value;
      target.written = value;
    };
    const firstName = targets.find(target => target.element.name === 'member-0-firstName');
    const lastName = targets.find(target => target.element.name === 'member-0-lastName');
    const signerNames = targets.filter(target => target.element.name.startsWith('waiver-0-'));
    const contactName = form.elements.namedItem('contactName');
    contactName?.addEventListener('input', () => {
      const name = contactName.value.trim().replace(/\s+/g, ' ');
      const space = name.indexOf(' ');
      write(firstName, space < 0 ? name : name.slice(0, space));
      write(lastName, space < 0 ? '' : name.slice(space + 1));
      for (const target of signerNames) write(target, name);
    });
  }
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
  ${refusalScript}
  ${phoneScript}
  async function post(path, body) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) {
      // Every refused promo code gets the same answer; the visitor can clear the code and continue without it.
      const reason = response.status === 400 ? (await response.clone().json().catch(() => null))?.error?.details?.reason : null;
      if (Array.isArray(reason) && reason.includes('sms_phone_required')) throw new Error('smsPhoneRequired');
      if (Array.isArray(reason) && reason.includes('code_refused')) throw new Error('codeRefused');
      throw new Error(response.status === 503 ? 'unavailable' : await refusal(response));
    }
    return response.json();
  }
  // One admission per distinct set of details and signatures; a retry after a failed submission reuses it. Clearing a
  // refused code reuses it too, so the join continues without the code; a new code needs a new admission to check it.
  let cached;
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!form.reportValidity()) return;
    const submit = form.querySelector('button[type=submit]');
    if (submit.disabled) return;
    submit.disabled = true; feedback.textContent = message('busy');
    try {
      const fields = new FormData(form), value = name => String(fields.get(name) || '');
      const phone = formPhone(form, fields);
      const contact = { name: value('contactName'), email: value('email'), ...(phone ? { phone } : {}) };
      // A blank name or guardian relationship would be refused by the contract with the generic message: name the signer fields instead, before anything is read or posted.
      const blankSigner = [...form.querySelectorAll('[data-member]')].some((fieldset, i) => [...fieldset.querySelectorAll('[data-waiver]')].some((_waiver, j) => {
        const prefix = 'waiver-' + i + '-' + j;
        return !value(prefix + '-name').trim() || (value(prefix + '-kind') === 'guardian' && !value(prefix + '-relationship').trim());
      }));
      if (blankSigner) throw new Error('signerRefused');
      const members = await Promise.all([...form.querySelectorAll('[data-member]')].map(async (fieldset, i) => ({
        member: { firstName: value('member-' + i + '-firstName'), lastName: value('member-' + i + '-lastName'), dateOfBirth: value('member-' + i + '-dateOfBirth') },
        signatures: await Promise.all([...fieldset.querySelectorAll('[data-waiver]')].map(async (waiver, j) => {
          const file = fields.get('waiver-' + i + '-' + j + '-image');
          const pngBase64 = file instanceof File && file.size ? await readImage(file) : images.get(waiver.querySelector('canvas'))();
          if (!pngBase64) throw new Error('signatureRequired');
          const prefix = 'waiver-' + i + '-' + j;
          const signer = value(prefix + '-kind') === 'guardian'
            ? { kind: 'guardian', name: value(prefix + '-name'), relationship: value(prefix + '-relationship') }
            : { kind: 'self', name: value(prefix + '-name') };
          return { templateId: waiver.dataset.template, templateVersion: Number(waiver.dataset.version), pngBase64, signer };
        })),
      })));
      const code = value('code').trim(), withCode = code ? { code } : {};
      const smsConsent = { smsNoticesConsent: value('smsNoticesConsent') === 'on', smsAnnouncementsConsent: value('smsAnnouncementsConsent') === 'on' };
      const admission = { planId: value('planId'), contact, members, honeypot: value('honeypot'), ...smsConsent }, key = JSON.stringify(admission);
      // The admission is sent as UTF-8; leave room below the server's exact limit.
      if (new Blob([key]).size > ${joinBodyBytes - 64 * 1024}) throw new Error('tooLarge');
      if (cached?.key !== key || (code && cached.code !== code)) cached = { key, code, data: (await post('/join/signatures', { ...admission, ...withCode })).data };
      await post('/api/public/join', { planId: value('planId'), contact, honeypot: value('honeypot'), ...smsConsent, ...withCode, members: members.map((person, i) => ({
        member: person.member, waivers: cached.data[i].map((image, j) => {
          const prefix = 'waiver-' + i + '-' + j;
          return { ...image, consent: true, signer: value(prefix + '-kind') === 'guardian'
            ? { kind: 'guardian', name: value(prefix + '-name'), relationship: value(prefix + '-relationship') } : { kind: 'self', name: value(prefix + '-name') } };
        }) })) });
      // The submission set an HttpOnly cookie naming only this pending join; payment continues from it. With a code, the
      // review step shows the discounted first invoice first.
      window.location.assign(code ? '/join/review' : '/join/checkout');
    } catch (error) {
      feedback.textContent = message(error instanceof Error ? error.message : 'failed') || message('failed');
      if (error instanceof Error && error.message === 'conflict') cached = undefined;
    } finally { submit.disabled = false; }
  });
})();`;
