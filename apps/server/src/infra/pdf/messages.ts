// SPDX-License-Identifier: AGPL-3.0-only
import messages from '../../../../../locales/en/pdf/pdf.json' with { type: 'json' };
import { createContextTranslator } from '../../core/language.js';
const t = createContextTranslator();
export const pdfText = (key: Exclude<keyof typeof messages, '$comment'>) => t('pdf/pdf:' + key);
