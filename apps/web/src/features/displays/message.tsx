// SPDX-License-Identifier: AGPL-3.0-only
import { t } from '../../lib/i18n.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import type { DisplayMessage } from './panel.js';

/** The message of Gym displays or one of its panels, with Try again beside a failed read that can be repeated. */
export function DisplayAlert({ message, onRetry }: { message: DisplayMessage | null; onRetry?: () => void }) {
  if (!message) return null;
  if (!message.error) return <Alert>{message.text}</Alert>;
  return <Alert variant="error" focusOnReveal={!message.opening}>
    <p>{message.text}</p>
    {message.retry && <Button variant="outline" onClick={onRetry}>{t('shell/shell:retry')}</Button>}
  </Alert>;
}

/** A Try again that worked takes its button with it: focus goes to the panel's heading, unless the person moved on. */
export function focusIfLost(heading: HTMLElement | null) {
  if (document.activeElement === document.body) heading?.focus({ preventScroll: true });
}
