import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { BACKEND_URL, ensureIsolatedUserSession, injectSessionIntoPage } from '../helpers/auth';

test.describe('Subscription & Billing Suite', () => {
  test('subscription pricing API returns Connect and Select tiers with 18% GST', async ({ request }) => {
    const res = await request.get(`${BACKEND_URL}/api/subscriptions/pricing`);
    expect(res.ok()).toBeTruthy();
    const json = await res.json();
    expect(json?.success).toBe(true);
    expect(json?.data?.gstPercent).toBe(18);
    expect(json?.data?.seller?.connect?.['12_months']?.baseDurationPrice).toBeGreaterThan(0);
    expect(json?.data?.seller?.select?.['12_months']?.baseDurationPrice).toBeGreaterThan(
      json?.data?.seller?.connect?.['12_months']?.baseDurationPrice
    );
  });

  test('vendor and buyer subscription/billing routes render cleanly', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    const vendorSession = await ensureIsolatedUserSession(request, { role: 'vendor' });
    if (vendorSession) {
      await injectSessionIntoPage(page, vendorSession);
    }

    await page.goto('/vendor/vendor-subscription');
    await expect(page.locator('body')).toBeVisible();
    await page.goto('/vendor/billing-history');
    await expect(page.locator('body')).toBeVisible();

    const buyerSession = await ensureIsolatedUserSession(request, { role: 'buyer' });
    if (buyerSession) {
      await injectSessionIntoPage(page, buyerSession);
    }
    await page.goto('/buyer/subscription-center');
    await expect(page.locator('body')).toBeVisible();
    detector.assertClean();
  });
});
