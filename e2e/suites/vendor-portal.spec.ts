import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { ensureIsolatedUserSession, injectSessionIntoPage } from '../helpers/auth';

test.describe('Vendor Portal Suite', () => {
  test('vendor profile, opportunity feed, and item catalogue render cleanly', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    const session = await ensureIsolatedUserSession(request, { role: 'vendor' });
    if (session) {
      await injectSessionIntoPage(page, session);
    }

    for (const route of ['/vendor/vendor-profile', '/vendor/opportunity-feed', '/vendor/item-catalogue']) {
      await page.goto(route);
      await expect(page.locator('body')).toBeVisible();
    }
    detector.assertClean();
  });
});
