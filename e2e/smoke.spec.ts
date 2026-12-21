import { test, expect, chromium } from '@playwright/test';
import path from 'node:path';

const distPath = path.resolve(process.cwd(), 'dist');

test.describe('Extension E2E smoke test', () => {
  test('loads unpacked extension, renders popup, and navigates settings', async () => {
    const context = await chromium.launchPersistentContext('', {
      headless: true,
      args: [`--disable-extensions-except=${distPath}`, `--load-extension=${distPath}`],
    });

    try {
      let [sw] = context.serviceWorkers();
      if (!sw) {
        sw = await context.waitForEvent('serviceworker', { timeout: 10_000 });
      }
      const extensionId = sw.url().split('/')[2];
      expect(extensionId).toBeTruthy();

      const page = await context.newPage();
      await page.goto(`chrome-extension://${extensionId}/popup.html`);

      await expect(page.locator('h1')).toHaveText('Meet Recorder');
      await expect(page.locator('#start-rec')).toBeVisible();
      await expect(page.locator('#btn-settings-toggle')).toBeVisible();

      // Open Settings view via keyboard-accessible button and close via Escape
      await page.click('#btn-settings-toggle');
      await expect(page.locator('#view-settings')).toBeVisible();
      await expect(page.locator('#btn-test-webhook')).toBeVisible();

      await page.keyboard.press('Escape');
      await expect(page.locator('#view-main')).toBeVisible();
    } finally {
      await context.close();
    }
  });
});
