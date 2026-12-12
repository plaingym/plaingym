// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, gyms } from '@plaingym/db';
import { AppError, listedLanguage } from '@plaingym/shared';
import type { MiddlewareHandler } from 'hono';
import type { RequestEnvironment } from '../core/context.js';
import { readAppCookie } from '../core/cookies.js';
import { createContextTranslator, languageCookie, personLocale, withLocale } from '../core/language.js';
import type { DemoPool } from './pool.js';
import { sandboxSettings } from './config.js';
import { withDemoGym } from './request.js';

export const showcaseReason = 'demo_showcase_read_only';
const t = createContextTranslator();
/**
 * The words of the prompt a server-rendered page shows for this refusal, in the current language, in the order
 * `publicCopyScript` reads them. Their placeholders stay for the script to fill.
 */
function copyPromptWords(): string[] {
  return [t('demo/demo:sharedTitle'), t('demo/demo:copyHelp'), t('demo/demo:copy'), t('demo/demo:copyClose'),
    t('demo/demo:queuePosition'), t('demo/demo:copyLimitError'), t('demo/demo:capacityError'), t('demo/demo:copyFailed'), t('demo/demo:queueLapsed')];
}
const authentication = new Set(['/api/demo/login', '/api/demo/sign-in-link', '/api/auth/sign-in/email', '/api/auth/sign-out']);
/** Mount after tenant resolution and before session handling or any tenant route. */
export function demoRequestGuard(pool: DemoPool, scope: typeof forGym = forGym): MiddlewareHandler<RequestEnvironment> {
  return async (c, next) => {
    const gymId = c.get('context').gym.gymId;
    const [gym] = await scope(gymId, tx => tx.select().from(gyms).where(eq(gyms.id, gymId)));
    const demo = sandboxSettings(gym?.settings);
    if (demo) {
      if (!demo.ready || ['pool', 'queued', 'retired'].includes(demo.kind ?? '') || (demo.kind !== 'showcase' && Date.parse(demo.expiresAt) <= c.get('context').clock.now().getTime()))
        throw new AppError('not_found', 'Not found');
      const read = ['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
      const link = /^\/(?:l(?:\/|$)|api\/links(?:\/|$))/.test(c.req.path);
      if (demo.kind === 'showcase' && (link || (!read && !authentication.has(c.req.path)))) {
        // This guard runs before the session and the request's language, so it reads the visitor's choice itself, and
        // as the request's language does, ignores it when the gym turned its language switcher off.
        const switcher = gym!.languageSwitcher !== false;
        const chosen = switcher ? listedLanguage(c.req.query('lang')) ?? listedLanguage(readAppCookie(c, languageCookie)) : undefined;
        throw withLocale(personLocale(chosen, gym!), () => new AppError('forbidden', t('demo/demo:copyHelp'),
          { reason: [showcaseReason], copyPrompt: copyPromptWords() }));
      }
      await pool.touch(gymId, gym);
    }
    if (gym) await withDemoGym(gym, next);
    else await next();
    // Demo gyms are fictional: their website and public pages stay out of search results.
    c.header('X-Robots-Tag', 'noindex, nofollow');
  };
}
