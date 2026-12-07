import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { BACKEND_URL, ensureIsolatedUserSession, injectSessionIntoPage } from '../helpers/auth';

test.describe('RFQ Management Suite', () => {
  test('buyer RFQ summary and RFQ list routes render without UI or 5xx errors', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    const session = await ensureIsolatedUserSession(request, { role: 'buyer' });
    if (session) {
      await injectSessionIntoPage(page, session);
    }

    await page.goto('/buyer/rfq-summary');
    await expect(page.locator('body')).toBeVisible();
    await page.goto('/buyer/rfqs');
    await expect(page.locator('body')).toBeVisible();
    detector.assertClean();
  });

  test('RFQ endpoints enforce authentication', async ({ request }) => {
    const res = await request.get(`${BACKEND_URL}/api/rfqs`);
    expect([401, 403]).toContain(res.status());
  });
});
