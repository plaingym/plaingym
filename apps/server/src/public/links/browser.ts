// SPDX-License-Identifier: AGPL-3.0-only
/** Progressive enhancement, bundled separately for the browser by styles.build.mjs. */
export function linkBrowser() {
  const token = location.pathname.split('/')[2] ?? '';
  const purpose = document.body.dataset.purpose ?? '';
  const base = '/api/links/' + purpose.replaceAll('_', '-');
  const tablet = document.body.dataset.tablet === 'true';
  const feedback = document.getElementById('feedback')!;
  const message = (key: string) => document.querySelector<HTMLElement>('[data-message="' + key + '"]')?.textContent ?? '';
  const say = (key: string) => { feedback.textContent = message(key); };
  let activePage = true;
  // The one feedback line is near the top of the page, far above a signing form on a phone: after a form's submit, bring
  // its message into view. A submit still saying "busy" is loading what comes next, so the page stays where it is.
  const reveal = () => { if (activePage && feedback.textContent !== message('busy')) feedback.scrollIntoView({ block: 'nearest' }); };
  const clear = () => { activePage = false; document.body.replaceChildren(); location.replace('/l/cleared'); };
  if (tablet && document.body.dataset.state === 'alreadyDone') { clear(); return; }
  let timeout: ReturnType<typeof setTimeout>;
  function touch() { clearTimeout(timeout); if (tablet) timeout = setTimeout(clear, 120_000); }
  for (const event of ['pointerdown', 'keydown']) document.addEventListener(event, touch);
  touch();
  document.querySelector('[data-exit]')?.addEventListener('click', event => { event.preventDefault(); clear(); });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  window.addEventListener('pagehide', () => { activePage = false; if (tablet) document.body.replaceChildren(); });
  async function call(path: string, body?: unknown) {
    const response = await fetch(base + path, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-link-tablet': String(tablet) },
      body: JSON.stringify(body ?? {}) });
    if (response.status === 404 || response.status === 410) { location.reload(); throw new Error('unavailable'); }
    if (!response.ok || (path === '/complete' && response.status !== 200)) {
      // The customer state is explicit and contains no processor identifiers.
      const result = await response.json().catch(() => ({})) as { cardSetupUnavailable?: boolean; error?: { message?: string; details?: { reason?: unknown } } };
      // Only a momentarily full queue (the busy reason) is worth retrying at once; any other 429 is a limit for now.
      const reason = result.error?.details?.reason, busy = Array.isArray(reason) && reason.includes('busy');
      // The payer already paid and the gym is checking it: not a change to reload for, and nothing to pay again.
      const review = Array.isArray(reason) && reason.includes('checkout_review');
      // A refused signer is known by the server's own words, which the page carries under the message that answers them.
      const signer = response.status === 400 ? [...document.querySelectorAll<HTMLElement>('[data-refusal]')].find(said => said.textContent === result.error?.message)?.dataset.refusal : undefined;
      say(result.cardSetupUnavailable ? 'customerMissing' : response.status === 429 ? busy ? 'retry' : 'limited' : response.status === 409 ? review ? 'checkoutReview' : 'conflict' : signer ?? 'failed');
      throw new Error('request failed');
    }
    if (!tablet && path === '/complete' && response.headers.get('Content-Location') === '/l/return') {
      location.replace('/l/return');
    }
    return response.json() as Promise<{ data: Record<string, unknown> }>;
  }
  async function busy(element: HTMLButtonElement, run: () => Promise<void>, status = 'busy') {
    element.disabled = true;
    say(status);
    try { await run(); }
    catch { if (activePage && feedback.textContent === message(status)) say('failed'); }
    finally { element.disabled = false; }
  }
  function done() {
    if (tablet) return clear();
    const template = document.querySelector<HTMLTemplateElement>('#completed-message');
    const main = document.querySelector('main');
    if (!template || !main) return;
    const footer = main.querySelector('footer');
    main.replaceChildren(template.content.cloneNode(true));
    if (footer) main.append(footer);
    main.querySelector<HTMLElement>('section')?.focus();
  }
  const announcementButton = document.querySelector<HTMLButtonElement>('[data-announcement-opt-out]');
  announcementButton?.addEventListener('click', () => {
    void busy(announcementButton, async () => {
      await call('', { optedOut: announcementButton.dataset.announcementOptOut === 'true' });
      location.reload();
    });
  });
  const portalClaim = document.querySelector<HTMLFormElement>('[data-portal-claim]');
  portalClaim?.addEventListener('submit', event => {
    event.preventDefault();
    const button = portalClaim.querySelector<HTMLButtonElement>('button')!;
    void busy(button, async () => {
      const fields = new FormData(portalClaim);
      const result = await call('/portal', { email: fields.get('email'), ...(fields.has('password') ? { password: fields.get('password') } : {}) });
      portalClaim.reset(); portalClaim.hidden = true; say(result.data.status === 'email_sent' ? 'portalEmailSent' : 'portalReady');
    }).then(reveal);
  });
  async function refreshOnboarding() {
    const response = await fetch(location.pathname, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('request failed');
    const updated = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (!activePage) return;
    const card = document.querySelector('[data-card-panel]');
    const button = card?.querySelector('[data-card-actions]') ?? card?.querySelector('[data-checkout]');
    const rows = [...updated.querySelectorAll('[data-card-panel] [data-card-status]')];
    if (card && button && rows.length) {
      card.querySelectorAll('[data-card-status]').forEach(row => row.remove());
      button.before(...rows);
    }
    say('incomplete');
  }
  const bindCheckout = (button: HTMLButtonElement) => button.addEventListener('click', () => {
    void busy(button, async () => { const result = await call('/checkout');
      if (tablet) location.replace(String(result.data.url)); else location.assign(String(result.data.url)); });
  });
  document.querySelectorAll<HTMLButtonElement>('[data-checkout]').forEach(bindCheckout);
  // Keeping the saved default method completes an onboarding link once every waiver is signed; otherwise it stays open.
  const keep = document.querySelector<HTMLButtonElement>('[data-keep-card]');
  keep?.addEventListener('click', () => { void busy(keep, async () => {
    const result = await call('/complete', { keepCard: true });
    if (result.data.completed) { done(); return; }
    // Refused: a fresh page still offering the method means a waiver is unsigned; otherwise the method can't be kept.
    const response = await fetch(location.pathname, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('request failed');
    const updated = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (!activePage) return;
    // The link was completed meanwhile (another tab or a card confirmation): show it done, not a refusal.
    if (updated.body.dataset.state === 'alreadyDone') { done(); return; }
    if (updated.querySelector('[data-keep-card]')) { say('keepUnsigned'); return; }
    // The method is gone: show the card panel as a fresh page draws it, with no keep offer.
    const card = document.querySelector('[data-card-panel]'), fresh = updated.querySelector('[data-card-panel]');
    if (card && fresh) {
      card.replaceWith(fresh);
      fresh.querySelectorAll<HTMLButtonElement>('[data-checkout]').forEach(bindCheckout);
      // The pressed keep button is gone with the old panel, so focus moves to the panel's Checkout button.
      fresh.querySelector<HTMLButtonElement>('[data-checkout]')?.focus();
    } else keep.remove();
    say('keepGone');
  }); });
  const complete = document.querySelector<HTMLButtonElement>('[data-complete]');
  complete?.addEventListener('click', () => { void busy(complete, async () => {
    const result = await call('/complete');
    if (result.data.completed) done();
    else if (purpose === 'onboarding') await refreshOnboarding();
    else say('incomplete');
  }); });
  // Returning from Stripe asks the server to verify current processor and local state.
  const returnedUrl = new URL(location.href), returned = returnedUrl.searchParams.get('returned') === '1';
  if (returned) { returnedUrl.searchParams.delete('returned'); history.replaceState(null, '', returnedUrl.pathname + returnedUrl.search + returnedUrl.hash); }
  if (complete && ['pay_invoice', 'update_card', 'onboarding'].includes(purpose) && returned) {
    void busy(complete, async () => {
      for (let attempt = 0; attempt <= 5; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, attempt * 1000));
        if (!activePage) return;
        const result = await call('/complete');
        if (!activePage) return;
        if (result.data.completed) { done(); return; }
      }
      // Refresh only the card status: the member may already be filling or drawing a waiver.
      if (purpose === 'onboarding') { await refreshOnboarding(); return; }
      say('incomplete');
    }, 'confirming');
  }
  document.querySelectorAll<HTMLFormElement>('[data-waiver]').forEach(form => {
    const canvas = form.querySelector('canvas')!, ctx = canvas.getContext('2d')!;
    const file = form.querySelector<HTMLInputElement>('[name="image"]')!;
    let drawn = false, active = false, uploaded: Record<string, unknown> | undefined;
    function reset() { ctx.clearRect(0, 0, canvas.width, canvas.height); drawn = false; uploaded = undefined; file.value = ''; }
    const point = (event: PointerEvent) => { const bounds = canvas.getBoundingClientRect(); return [(event.clientX - bounds.left) * canvas.width / bounds.width, (event.clientY - bounds.top) * canvas.height / bounds.height] as const; };
    canvas.addEventListener('pointerdown', event => {
      active = true; uploaded = undefined; file.value = ''; canvas.setPointerCapture(event.pointerId);
      ctx.lineWidth = 4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#172524';
      ctx.beginPath(); ctx.moveTo(...point(event));
    });
    canvas.addEventListener('pointermove', event => { if (active) { ctx.lineTo(...point(event)); ctx.stroke(); drawn = true; } });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(event, () => { active = false; });
    form.querySelector('[data-clear-signature]')?.addEventListener('click', reset);
    file.addEventListener('change', () => { uploaded = undefined; });
    const kind = form.querySelector<HTMLSelectElement>('[name="kind"]')!;
    const relationship = form.querySelector<HTMLInputElement>('[name="relationship"]')!;
    kind.addEventListener('change', () => { relationship.required = kind.value === 'guardian'; form.querySelector<HTMLElement>('[data-relationship]')!.hidden = !relationship.required; });
    form.addEventListener('submit', event => {
      event.preventDefault();
      const button = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
      if (!drawn && !file.files?.length) { say('signatureRequired'); reveal(); return; }
      const name = form.querySelector<HTMLInputElement>('[name="name"]')!.value.trim();
      // A blank name or guardian relationship would be refused after the upload with the generic failure: check them first.
      if (!name || (kind.value === 'guardian' && !relationship.value.trim())) { say('signerRequired'); reveal(); return; }
      void busy(button, async () => {
        const member = purpose === 'onboarding' ? { memberId: form.dataset.member } : {};
        if (!uploaded) {
          const chosen = file.files?.[0];
          if (chosen && (chosen.size > 256 * 1024 || chosen.type !== 'image/png')) { say('signatureRequired'); return; }
          const dataUrl = chosen ? await new Promise<string>((resolve, reject) => {
            const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsDataURL(chosen);
          }) : canvas.toDataURL('image/png');
          const result = await call('/signature-images', { ...member, pngBase64: dataUrl.split(',')[1] });
          uploaded = result.data;
        }
        await call(purpose === 'onboarding' ? '/waivers' : '', { ...member, ...uploaded,
          templateId: form.dataset.template, templateVersion: Number(form.dataset.version), consent: true,
          signer: kind.value === 'guardian' ? { kind: 'guardian', name, relationship: relationship.value.trim() } : { kind: 'self', name } });
        if (purpose === 'sign_waiver') {
          // Opening the page checks every required template before consuming this link.
          const response = await fetch(location.pathname, { credentials: 'same-origin', cache: 'no-store' });
          if (!response.ok) throw new Error('request failed');
          const updated = new DOMParser().parseFromString(await response.text(), 'text/html');
          if (updated.body.dataset.state === 'alreadyDone') { done(); return; }
          location.reload(); return;
        }
        const result = await call('/complete');
        if (result.data.completed) { done(); return; }
        location.reload();
      }).then(reveal);
    });
  });
}
