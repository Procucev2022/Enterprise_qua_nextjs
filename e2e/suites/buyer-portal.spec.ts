import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { BACKEND_URL, ensureIsolatedUserSession, injectSessionIntoPage } from '../helpers/auth';

test.describe('Buyer Portal Suite', () => {
  test('buyer directory and profile routes load without runtime or 5xx errors', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    const session = await ensureIsolatedUserSession(request, { role: 'buyer' });
    if (session) {
      await injectSessionIntoPage(page, session);
    }

    await page.goto('/buyer/buyer-directory');
    await expect(page.locator('body')).toBeVisible();
    await page.goto('/buyer/vendor-summary');
    await expect(page.locator('body')).toBeVisible();
    detector.assertClean();
  });

  test('buyer routes deny vendor role on buyer-only API endpoints', async ({ request }) => {
    const vendorSession = await ensureIsolatedUserSession(request, { role: 'vendor' });
    if (vendorSession) {
      const res = await request.get(`${BACKEND_URL}/api/buyer-accounts`, {
        headers: { Authorization: `Bearer ${vendorSession.token}` },
      });
      expect([401, 403]).toContain(res.status());
    }
  });
});
