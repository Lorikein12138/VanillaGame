import { defineConfig } from '@playwright/test';

const channel = process.env.PLAYWRIGHT_CHANNEL || undefined;

export default defineConfig({
  testDir: 'tests/browser',
  timeout: 20_000,
  workers: 1,
  use: { baseURL: process.env.BROWSER_BASE_URL || 'http://localhost:3000', browserName: 'chromium', channel },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: 'narrow', use: { viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true } },
  ],
});
