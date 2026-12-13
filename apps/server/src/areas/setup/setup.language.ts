// SPDX-License-Identifier: AGPL-3.0-only
// The wizard shows the language its country screen chose before the gym holds it: before an owner exists there is no gym
// or person to read one from, and until the gym details are saved the gym is still in English. So the wizard sends the
// language it shows in a header, and setup's routes answer in it.
import { AppError, englishLanguage, listedLanguage } from '@plaingym/shared';
import messages from '../../../../../locales/en/setup/errors.json' with { type: 'json' };
import { createContextTranslator, personLocale, withLocale } from '../../core/language.js';

export const wizardLanguageHeader = 'x-setup-language';
/** The setup area's refusals, in the current request's language. */
export const setupError = createContextTranslator({ 'setup/errors': messages });

/** Runs `fn` in the language the wizard asked for; without a listed one it keeps the request's own. */
export function inWizardLanguage<T>(header: string | undefined, fn: () => T): T {
  const language = listedLanguage(header);
  return language ? withLocale(personLocale(language, { language: englishLanguage, region: null }), fn) : fn();
}

/** The refusals core raises on the routes before an owner exists, ahead of setup's handler (`core/app.ts`). */
export type WizardRefusal = 'originNotAllowed' | 'tooManyRequests' | 'invalidRequest' | 'requestTooLarge' | 'lengthRequired';
/**
 * One of core's own refusals of a setup request, in the language the wizard asked for: the same code, status and details,
 * with its message translated. Without a listed language it is `refusal` itself, unchanged.
 */
export function inWizardRefusal(header: string | undefined, refusal: AppError, message: WizardRefusal): AppError {
  if (!listedLanguage(header)) return refusal;
  return inWizardLanguage(header, () => new AppError(refusal.code, setupError(`setup/errors:${message}`), refusal.details));
}
