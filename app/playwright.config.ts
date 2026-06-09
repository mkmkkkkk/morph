import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  timeout: 30000,
  use: {
    baseURL: 'http://localhost:8081',
    viewport: { width: 390, height: 844 }, // iPhone 14 size
    actionTimeout: 5000,
  },
  webServer: undefined, // Expo dev server already running
});
