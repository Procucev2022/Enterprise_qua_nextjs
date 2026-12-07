import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { ensureIsolatedUserSession, injectSessionIntoPage } from '../helpers/auth';

test.describe('Dashboard Suite', () => {
  test('buyer dashboard and command center render without UI or 5xx errors', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    const buyerSession = await ensureIsolatedUserSession(request, { role: 'buyer' });
    if (buyerSession) {
      await injectSessionIntoPage(page, buyerSession);
    }

    await page.goto('/buyer/dashboard');
    await expect(page.locator('body')).toBeVisible();
    await page.goto('/buyer/command-center');
    await expect(page.locator('body')).toBeVisible();
    detector.assertClean();
  });
});
