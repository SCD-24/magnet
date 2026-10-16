import { defineConfig, devices } from '@playwright/test';

const MOCK_PORT = 4010;
const WEB_PORT = 4173;
const MOCK_URL = `http://localhost:${MOCK_PORT}`;
const WEB_URL = `http://localhost:${WEB_PORT}`;
const isCI = Boolean(process.env.CI);
const SERVER_TIMEOUT_MS = 60_000;

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: isCI ? 1 : 0,
  reporter: isCI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: WEB_URL, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'tsx --conditions=development e2e/mock/server.ts',
      url: `${MOCK_URL}/healthz`,
      cwd: '..',
      reuseExistingServer: !isCI,
      timeout: SERVER_TIMEOUT_MS,
      env: { PORT: String(MOCK_PORT) },
    },
    {
      command: `vite --port ${WEB_PORT} --strictPort`,
      url: WEB_URL,
      cwd: '..',
      reuseExistingServer: !isCI,
      timeout: SERVER_TIMEOUT_MS,
      env: {
        VITE_OIDC_ISSUER: `${MOCK_URL}/oidc`,
        VITE_OIDC_CLIENT_ID: 'magnet-web-e2e',
        VITE_PLATFORM_API_URL: MOCK_URL,
        VITE_PLATFORM_WS_URL: `ws://localhost:${MOCK_PORT}`,
        VITE_EVENT_INGESTION_URL: MOCK_URL,
      },
    },
  ],
});
