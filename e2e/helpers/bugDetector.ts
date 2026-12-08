import { expect, type Page } from '@playwright/test';

export interface BugDetector {
  pageErrors: string[];
  consoleErrors: string[];
  serverErrors: Array<{ url: string; status: number }>;
  assertClean: () => void;
}

/**
 * Attaches listeners to detect uncaught UI exceptions, console errors, and 5xx backend responses
 * during a Playwright test run.
 */
export function attachBugDetector(
  page: Page,
  options: { allowConsolePatterns?: RegExp[] } = {}
): BugDetector {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const serverErrors: Array<{ url: string; status: number }> = [];
  const allowPatterns = options.allowConsolePatterns || [
    /Download the React DevTools/i,
    /Failed to load resource: the server responded with a status of 401/i,
  ];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err));
  });

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (allowPatterns.some((re) => re.test(text))) return;
    consoleErrors.push(text);
  });

  page.on('response', (res) => {
    if (res.status() >= 500) {
      serverErrors.push({ url: res.url(), status: res.status() });
    }
  });

  return {
    pageErrors,
    consoleErrors,
    serverErrors,
    assertClean: () => {
      expect(pageErrors, `Uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([]);
      expect(consoleErrors, `Console errors: ${consoleErrors.join(' | ')}`).toEqual([]);
      expect(serverErrors, `5xx responses: ${JSON.stringify(serverErrors)}`).toEqual([]);
    },
  };
}
