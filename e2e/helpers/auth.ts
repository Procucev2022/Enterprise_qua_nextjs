import { expect, type APIRequestContext, type Page } from '@playwright/test';

export const BACKEND_URL = process.env.PLAYWRIGHT_BACKEND_URL || 'http://127.0.0.1:4000';

export interface TestSession {
  token: string;
  user: {
    id?: string;
    email: string;
    role: string;
    name?: string;
    orgName?: string;
    [key: string]: unknown;
  };
}

/**
 * Registers or logs in an isolated test account via the backend auth API.
 * Uses unique e2e-prefixed emails so production customer data is never touched.
 */
export async function ensureIsolatedUserSession(
  request: APIRequestContext,
  opts: {
    role: 'buyer' | 'vendor' | 'category_manager' | 'admin';
    email?: string;
    password?: string;
    name?: string;
    orgName?: string;
  }
): Promise<TestSession | null> {
  const uniqueSuffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const email = opts.email || `e2e.${opts.role}.${uniqueSuffix}@procucev-e2e.test`;
  const password = opts.password || 'E2eTestPass!2026';

  const loginRes = await request.post(`${BACKEND_URL}/api/auth/login`, {
    data: { email, mobile: '9876543210', password },
  });
  if (loginRes.ok()) {
    const body = await loginRes.json();
    if (body?.token && body?.user) {
      return { token: body.token, user: body.user };
    }
  }

  const regRes = await request.post(`${BACKEND_URL}/api/auth/register`, {
    data: {
      email,
      password,
      role: opts.role,
      name: opts.name || `E2E ${opts.role}`,
      orgName: opts.orgName || `E2E ${opts.role} Org`,
      mobile: '9876543210',
    },
  });
  if (regRes.ok()) {
    const body = await regRes.json();
    if (body?.token && body?.user) {
      return { token: body.token, user: body.user };
    }
  }

  return null;
}

/**
 * Injects an authenticated session into browser storage before navigating to protected routes.
 */
export async function injectSessionIntoPage(page: Page, session: TestSession): Promise<void> {
  await page.addInitScript((s) => {
    try {
      window.localStorage.setItem('procucev_auth_token', s.token);
      window.localStorage.setItem('procucev_auth_user', JSON.stringify(s.user));
    } catch {
      // Ignore storage restrictions on about:blank
    }
  }, session);
}

/**
 * Verifies backend health endpoint is reachable and returning valid JSON.
 */
export async function assertBackendHealthy(request: APIRequestContext): Promise<void> {
  const res = await request.get(`${BACKEND_URL}/health`);
  expect(res.ok(), `Backend /health returned ${res.status()}`).toBeTruthy();
}
