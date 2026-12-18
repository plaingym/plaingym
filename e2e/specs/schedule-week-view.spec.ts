// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, gymOrigin } from '../support.js';
import { accessibleLayout } from '../responsive.js';

// The admin calendar against fixture answers at phone and desktop widths, in English and in Portuguese: every badge stays
// inside its class card (the seven columns of a wide screen are the narrow case), and the class tag editor and a class
// with no program say what that means. The server's own rules are covered by its tests.
const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const createdAt = '2026-11-01T00:00:00Z';
const tag = { id: id(2), name: 'Competitionpreparationintensive', createdAt, revision: 1 };
const session = { id: id(3), name: 'Open training', startsAt: '2026-11-11T18:00:00Z', endsAt: '2026-11-11T19:30:00Z',
  cancelBefore: '2026-11-11T17:00:00Z', templateId: null, coachId: id(4), status: 'scheduled', capacity: null, notes: null,
  programIds: [], tagIds: [tag.id], coverRequest: { id: id(5), requestedBy: { id: id(4), name: 'Sam Coach' }, note: null, createdAt },
  createdAt, revision: 1 };
const copy = {
  en: { status: 'Scheduled', cover: 'Needs cover', newClass: 'New weekly class', tags: 'Class tags',
    noProgram: 'With no program, visits count toward no promotion.',
    tagsPublic: 'Tag names show on your public website while the website is on.' },
  'pt-BR': { status: 'Agendada', cover: 'Precisa de substituto', newClass: 'Nova aula semanal', tags: 'Etiquetas de aula',
    noProgram: 'Sem programa, as visitas não contam para nenhuma graduação.',
    tagsPublic: 'Os nomes das etiquetas aparecem no site público da academia enquanto o site está ativado.' },
} as const;
const list = (data: unknown[]) => ({ data, pagination: { offset: 0, limit: 100, total: data.length } });

for (const width of [360, 1024, 1280]) for (const language of ['en', 'pt-BR'] as const) {
  test(`class card badges stay inside their card at ${width}px in ${language}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.clock.install({ time: new Date('2026-11-11T12:00:00Z') });
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: {
        gym: { id: id(1), name: 'Our Gym', timezone: 'UTC', currency: 'USD', enabledModules: [], language },
        session: { userId: id(1), displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false },
      } } });
      if (path === '/api/schedule/options') return route.fulfill({ json: { data: { timezone: 'UTC',
        programs: [{ id: id(6), name: 'Practice' }], coaches: [{ id: id(4), name: 'Sam Coach' }] } } });
      if (path === '/api/schedule/sessions') return route.fulfill({ json: list([session]) });
      if (path === '/api/schedule/tags') return route.fulfill({ json: list([tag]) });
      return route.fulfill({ json: list([]) });
    });
    await page.goto(gymOrigin + '/admin/schedule');
    const text = copy[language];
    const card = page.getByRole('button').filter({ hasText: session.name });
    await expect(card.getByText(text.cover, { exact: true })).toBeVisible();
    // A wide screen shows the week's seven columns; a phone shows the agenda.
    await expect(page.getByRole('region').filter({ has: card })).toHaveCount(width === 1280 ? 1 : 0);
    const outer = (await card.boundingBox())!;
    for (const label of [text.cover, tag.name]) {
      const badge = card.getByText(label, { exact: true });
      const inner = (await badge.boundingBox())!;
      expect(inner.x, label).toBeGreaterThanOrEqual(outer.x);
      expect(inner.x + inner.width, label).toBeLessThanOrEqual(outer.x + outer.width + 0.5);
      expect(await badge.evaluate(element => element.scrollWidth <= element.clientWidth + 1), label).toBe(true);
    }
    // A scheduled class is the usual one, so its card says nothing about its status.
    await expect(card.getByText(text.status, { exact: true })).toHaveCount(0);
    // The class tags stay folded until opened.
    await expect(page.getByText(text.tagsPublic, { exact: true })).toBeHidden();
    await page.getByRole('heading', { name: text.tags, exact: true }).click();
    await expect(page.getByText(text.tagsPublic, { exact: true })).toBeVisible();
    await accessibleLayout(page, info, 'schedule-badges');
    await page.screenshot({ path: info.outputPath(`schedule-badges-${language}-${width}.png`), fullPage: true });
    await page.getByRole('button', { name: text.newClass, exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: text.newClass, exact: true });
    await expect(dialog.getByText(text.noProgram, { exact: true })).toBeVisible();
    await dialog.getByRole('checkbox', { name: 'Practice', exact: true }).check();
    await expect(dialog.getByText(text.noProgram, { exact: true })).toHaveCount(0);
    await dialog.getByRole('checkbox', { name: 'Practice', exact: true }).uncheck();
    await expect(dialog.getByText(text.noProgram, { exact: true })).toBeVisible();
    await accessibleLayout(page, info, 'schedule-no-program');
    await dialog.getByText(text.noProgram, { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`schedule-no-program-${language}-${width}.png`) });
  });
}
