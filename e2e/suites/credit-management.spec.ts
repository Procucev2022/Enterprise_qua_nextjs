import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { BACKEND_URL, ensureIsolatedUserSession, injectSessionIntoPage } from '../helpers/auth';

test.describe('Credit Management Suite', () => {
  test('credit history tab renders and credit endpoints enforce authentication', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    const unauthCredits = await request.get(`${BACKEND_URL}/api/vendors/rfq-credits`);
    expect([401, 403]).toContain(unauthCredits.status());

    const vendorSession = await ensureIsolatedUserSession(request, { role: 'vendor' });
    if (vendorSession) {
      await injectSessionIntoPage(page, vendorSession);
    }

    await page.goto('/vendor/billing-history?tab=credits');
    await expect(page.locator('body')).toBeVisible();
    detector.assertClean();
  });
});
