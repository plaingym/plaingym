// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { loadLanguage, t } from './i18n.js';

/** Every message that names a check-in without a class, or the schedule's type for such a session. */
const words = [
  ['kiosk/kiosk:openMat', 'Open training', 'Treino livre'],
  ['kiosk/qr:openMat', 'Open training', 'Treino livre'],
  ['portal/progress:openMat', 'Open training', 'Treino livre'],
  ['schedule/schedule:open_mat', 'Open training', 'Treino livre'],
  ['website/site:openMat', 'Open training', 'Treino livre'],
  ['attendance/attendance:openMatTotalLabel', 'Open training', 'Treino livre'],
  ['attendance/attendance:openMat', 'Open training check-in', 'Check-in de treino livre'],
  ['attendance/attendance:recordOpenMat', 'Record open training visit', 'Registrar visita a treino livre'],
  ['attendance/attendance:recorded', 'Open training visit recorded.', 'Visita a treino livre registrada.'],
] as const;
const sentences = [
  ['attendance/attendance:openMatHelp', 'Open training counts toward', 'O treino livre só conta'],
  ['dashboard/dashboard:description.not_seen', 'Open training counts as a visit.', 'O treino livre conta como visita.'],
  ['settings/settings:openMatCountsAsClass', 'Count open training as classes', 'Contar treino livre como aula'],
  ['settings/settings:openMatHelp', 'open training visits are recorded', 'presenças em treino livre'],
  ['reports/screens:coachingHelp', 'open training sessions are left out', 'treinos livres ficam de fora'],
] as const;

describe('the words for a check-in without a class', () => {
  afterEach(async () => { await loadLanguage('en', null); });

  it.each([['en', 1], ['pt-BR', 2]] as const)('reads the same for any kind of gym in %s', async (language, column) => {
    await loadLanguage(language, language === 'pt-BR' ? 'BR' : null);
    for (const row of words) expect(t(row[0]), row[0]).toBe(row[column]);
    for (const row of sentences) expect(t(row[0]), row[0]).toContain(row[column]);
  });

  it('counts the visits', () => {
    expect(t('attendance/attendance:openMatTotal', { count: '3' })).toBe('Open training visits: 3');
  });
});
