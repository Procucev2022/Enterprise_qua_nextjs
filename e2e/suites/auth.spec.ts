import { test, expect } from '@playwright/test';
import { attachBugDetector } from '../helpers/bugDetector';
import { BACKEND_URL, ensureIsolatedUserSession } from '../helpers/auth';

test.describe('Authentication Suite', () => {
  test('login screen displays email/password controls and rejects invalid credentials', async ({ page, request }) => {
    const detector = attachBugDetector(page);
    await page.goto('/login');
    await expect(page.locator('input[type="email"], input[name="email"]').first()).toBeVisible();

    const badLogin = await request.post(`${BACKEND_URL}/api/auth/login`, {
      data: { email: 'nonexistent.e2e@procucev-e2e.test', password: 'WrongPassword123!' },
    });
    expect([400, 401, 403]).toContain(badLogin.status());
    detector.assertClean();
  });

  test('admin-only /api/auth/users enforces role-based access control', async ({ request }) => {
    const buyerSession = await ensureIsolatedUserSession(request, { role: 'buyer' });
    if (buyerSession) {
      const res = await request.get(`${BACKEND_URL}/api/auth/users`, {
        headers: { Authorization: `Bearer ${buyerSession.token}` },
      });
      expect([401, 403]).toContain(res.status());
    }
  });
});
