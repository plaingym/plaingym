// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Server-rendered intake pages reuse the same destination-host exchange as the SPA. The prompt's words come with the
 * refusal, in the visitor's language (`demo/guard.ts`); the English written here, which the tests hold to the catalog,
 * is for a refusal without them.
 */
export const publicCopyScript = String.raw`async function demoCopyPrompt(response) {
  if (response.status !== 403) return false;
  const details = (await response.clone().json().catch(() => null))?.error?.details;
  const reason = details?.reason;
  if (!Array.isArray(reason) || !reason.includes('demo_showcase_read_only')) return false;
  let dialog = document.querySelector('[data-demo-copy]');
  if (dialog) { dialog.showModal(); return true; }
  const words = Array.isArray(details.copyPrompt) ? details.copyPrompt : [];
  const say = (index, english) => typeof words[index] === 'string' ? words[index] : english;
  dialog = document.createElement('dialog'); dialog.dataset.demoCopy = '';
  dialog.className = 'm-auto w-[calc(100%-2rem)] max-w-lg space-y-4 rounded-xl border border-border bg-background p-4 sm:p-6';
  dialog.setAttribute('aria-label', say(0, 'Shared demo'));
  const title = document.createElement('h2'); title.textContent = say(0, 'Shared demo');
  title.className = 'text-lg font-semibold';
  const description = document.createElement('p'); description.textContent = say(1, 'This demo is shared. Make your own copy to change things.');
  const button = document.createElement('button'); button.type = 'button'; button.textContent = say(2, 'Make my own copy');
  button.className = 'min-h-11 rounded-lg bg-primary px-4 py-3 font-semibold text-primary-foreground';
  const status = document.createElement('p'); status.setAttribute('role', 'status');
  const close = document.createElement('button'); close.type = 'button'; close.textContent = say(3, 'Close');
  close.className = 'min-h-11 px-4 py-3'; close.addEventListener('click', () => dialog.close());
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    // Set while a progress poll is out: its 404 means the place in line ended.
    let polling = false;
    try {
      const page = ['/join', '/trial', '/drop-in'].includes(location.pathname) ? location.pathname : '/demo';
      const request = async (path, body) => {
        const result = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
        if (result.status === 429) {
          const reason = (await result.json().catch(() => null))?.error?.details?.reason;
          const retryAfter = result.headers.get('Retry-After');
          const seconds = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 0;
          if (Array.isArray(reason) && reason.includes('demo_copy_limit') && Number.isSafeInteger(seconds) && seconds >= 1) {
            throw Object.assign(new Error('Copy limit reached'), { minutes: Math.max(1, Math.ceil(seconds / 60)) });
          }
          throw Object.assign(new Error('Copy capacity reached'), { capacity: true });
        }
        if (!result.ok) throw Object.assign(new Error('Copy failed'), { status: result.status });
        return (await result.json()).data;
      };
      let role = 'student';
      try { const saved = sessionStorage.getItem('demo-role'); if (['owner', 'coach', 'student'].includes(saved)) role = saved; } catch {}
      try {
        const current = (await request('/api/auth/bootstrap')).session;
        if (current?.roles?.includes('owner') || current?.roles?.includes('admin')) role = 'owner';
        else if (current?.roles?.includes('coach')) role = 'coach';
        else if (current?.member) role = 'student';
      } catch {}
      let data = await request('/api/demo/sandboxes', { role, page });
      const deadline = Date.now() + 3600000;
      while (data.pending) {
        if (Date.now() >= deadline) throw new Error('Copy timed out');
        status.textContent = say(4, 'Your place in line: {position}. Your copy will open automatically.').replace('{position}', String(data.position));
        await new Promise(resolve => setTimeout(resolve, 2000));
        polling = true;
        data = await request('/api/demo/creations/' + encodeURIComponent(data.ticket));
      }
      const destination = new URL('/demo', data.origin);
      // The copy is another host, which the visitor's language cookie doesn't reach.
      const language = document.documentElement.lang;
      if (language && language !== 'en') destination.searchParams.set('lang', language);
      destination.hash = new URLSearchParams({ copyToken: data.handoffToken }).toString();
      location.assign(destination.href);
    } catch (error) {
      if (error?.minutes) status.textContent = say(5, "You've reached the hourly limit on new demo copies from this network. Please try again in {minutes} min.")
        .replace('{minutes}', String(error.minutes));
      else if (error?.capacity) status.textContent = say(6, 'Demo capacity is temporarily full. Please try again later.');
      // The ticket ended: it lapsed while this page wasn't checking it (a hidden tab, say), or its hour ran out.
      else if (polling && error?.status === 404) status.textContent = say(8, 'Your place in line has ended. Please try again.');
      else status.textContent = say(7, 'We could not create your copy. Please try again.');
      button.disabled = false;
    }
  });
  dialog.append(title, description, button, status, close); document.body.append(dialog); dialog.showModal();
  return true;
}`;
