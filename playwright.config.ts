import { defineConfig, devices } from '@playwright/test';

const frontendUrl = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3000';
const backendUrl = process.env.PLAYWRIGHT_BACKEND_URL || 'http://127.0.0.1:4000';
const skipWebServer = process.env.PLAYWRIGHT_SKIP_WEBSERVER === '1';

export default defineConfig({
  testDir: './e2e/suites',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
    ['json', { outputFile: 'test-results/playwright-results.json' }],
  ],
  use: {
    baseURL: frontendUrl,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  ...(skipWebServer
    ? {}
    : {
        webServer: [
          {
            command: 'node backend/src/server.js',
            url: `${backendUrl}/health`,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000,
            env: {
              PORT: '4000',
              NODE_ENV: process.env.CI ? 'production' : 'development',
              CLOUDFLARE_ACCOUNT_ID: '',
              CLOUDFLARE_D1_DATABASE_ID: '',
              CLOUDFLARE_API_TOKEN: '',
            },
          },
          {
            command: process.env.CI
              ? 'npm run start --prefix frontend'
              : 'npm run dev --prefix frontend',
            url: frontendUrl,
            reuseExistingServer: !process.env.CI,
            timeout: 120_000,
            env: {
              NEXT_PUBLIC_BACKEND_URL: backendUrl,
              NODE_BACKEND_URL: backendUrl,
            },
          },
        ],
      }),
});
