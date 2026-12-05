// SPDX-License-Identifier: AGPL-3.0-only
import messages from '../../../../../locales/en/waivers/validation.json' with { type: 'json' };
import { createContextTranslator } from '../../core/language.js';
const t = createContextTranslator();
export const waiverValidation = (key: Exclude<keyof typeof messages, '$comment'>, values?: Record<string, string | number>) => t('waivers/validation:' + key, values);
