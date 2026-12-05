// SPDX-License-Identifier: AGPL-3.0-only
// The app's Content Security Policy has no 'unsafe-eval'.
import './validation';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { startPageLanguage } from './lib/page-language';
import './app/styles.css';
const root = document.getElementById('root');
if (!root) throw new Error('Missing root element');
// The page's language is loaded before the app module is imported, so translations read at module scope already see it.
void startPageLanguage().then(() => import('./app')).then(({ App }) => {
  createRoot(root).render(<StrictMode><App /></StrictMode>);
});
