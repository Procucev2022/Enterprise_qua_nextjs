import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { assertBackendHealthy, BACKEND_URL } from '../helpers/auth';

test.describe('Critical Smoke & Regression Suite', () => {
  test('backend health and public subscription pricing API respond cleanly', async ({ request }) => {
    await assertBackendHealthy(request);

    const pricingRes = await request.get(`${BACKEND_URL}/api/subscriptions/pricing`);
    expect(pricingRes.ok(), `Pricing API failed with ${pricingRes.status()}`).toBeTruthy();
    const pricingJson = await pricingRes.json();
    expect(pricingJson?.success).toBe(true);
    expect(pricingJson?.data?.seller?.connect).toBeTruthy();
    expect(pricingJson?.data?.seller?.select).toBeTruthy();
  });

  test('login page renders without UI or 5xx errors', async ({ page }) => {
    const detector = attachBugDetector(page);
    await page.goto('/login');
    await expect(page).toHaveURL(/\/login/);
    await expect(page.locator('body')).toBeVisible();
    detector.assertClean();
  });

  test('protected API endpoints reject unauthenticated requests', async ({ request }) => {
    const res = await request.get(`${BACKEND_URL}/api/vendors/rfq-credits`);
    expect([401, 403]).toContain(res.status());
  });
});
