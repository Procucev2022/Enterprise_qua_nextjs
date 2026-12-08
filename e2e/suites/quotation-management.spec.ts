import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { ensureIsolatedUserSession, injectSessionIntoPage } from '../helpers/auth';

test.describe('Quotation Management Suite', () => {
  test('vendor quotation form and buyer quote matrix render cleanly', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    const vendorSession = await ensureIsolatedUserSession(request, { role: 'vendor' });
    if (vendorSession) {
      await injectSessionIntoPage(page, vendorSession);
    }

    await page.goto('/vendor/quotation-form');
    await expect(page.locator('body')).toBeVisible();

    const buyerSession = await ensureIsolatedUserSession(request, { role: 'buyer' });
    if (buyerSession) {
      await injectSessionIntoPage(page, buyerSession);
    }
    await page.goto('/buyer/quote-matrix');
    await expect(page.locator('body')).toBeVisible();
    detector.assertClean();
  });
});
