// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { isPageNavigation } from './suspended-notice.js';

const navigation = (path: string) => isPageNavigation(new Request('https://gym.example.test' + path, { headers: { accept: 'text/html' } }));

describe('page navigation', () => {
  it('takes a path whose last segment has no dot as a page, outside the API and the webhooks', () => {
    for (const path of ['/', '/admin', '/admin/members', '/a.b/c', '/admin/', '/a.b/'])
      expect(navigation(path), path).toBe(true);
    for (const path of ['/api/x', '/api', '/webhooks/stripe', '/assets/app.js', '/a/b.', '/favicon.ico', '/.well-known'])
      expect(navigation(path), path).toBe(false);
  });

  it('reads a long path of dots in linear time', () => {
    const dots = '/' + '.'.repeat(15_000) + '/';
    // Wide enough for a loaded CI runner; a linear read takes well under a millisecond.
    for (const [path, page] of [[dots, true], [dots + 'x.y', false]] as const) {
      const started = performance.now();
      expect(navigation(path)).toBe(page);
      expect(performance.now() - started, path.slice(-4)).toBeLessThan(20);
    }
  });
});
