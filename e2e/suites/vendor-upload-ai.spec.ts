import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { BACKEND_URL, ensureIsolatedUserSession, injectSessionIntoPage } from '../helpers/auth';

test.describe('Vendor Upload & AI Categorization Suite', () => {
  test('ingestion wizard route renders without UI or 5xx errors', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    const session = await ensureIsolatedUserSession(request, { role: 'buyer' });
    if (session) {
      await injectSessionIntoPage(page, session);
    }

    await page.goto('/buyer/ingestion-wizard');
    await expect(page.locator('body')).toBeVisible();
    detector.assertClean();
  });

  test('bulk vendor import endpoint rejects unauthenticated or vendor-role uploads', async ({ request }) => {
    const unauthRes = await request.post(`${BACKEND_URL}/api/vendors/bulk-import`, {
      data: { vendors: [] },
    });
    expect([401, 403]).toContain(unauthRes.status());

    const vendorSession = await ensureIsolatedUserSession(request, { role: 'vendor' });
    if (vendorSession) {
      const res = await request.post(`${BACKEND_URL}/api/vendors/bulk-import`, {
        headers: { Authorization: `Bearer ${vendorSession.token}` },
        data: { vendors: [] },
      });
      expect([401, 403]).toContain(res.status());
    }
  });
});
