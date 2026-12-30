import { test, expect } from '@playwright/test';

test.describe('PWA install setup', () => {
  test('exposes manifest and install UI', async ({ page }) => {
    await page.goto('/');

    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
      'href',
      '/manifest.webmanifest'
    );

    const manifestResponse = await page.request.get('/manifest.webmanifest');
    expect(manifestResponse.ok()).toBeTruthy();

    const manifest = await manifestResponse.json();
    expect(manifest.name).toBe('Zine-ify');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons?.length).toBeGreaterThan(0);

    await expect(page.locator('pwa-install')).toHaveCount(1);
    await expect(page.locator('zineify-install-banner')).toHaveCount(0);

    const install = await page.evaluate(() => {
      const el = document.querySelector('pwa-install');
      const ctor = customElements.get('pwa-install');
      return {
        defined: typeof ctor === 'function',
        isRegisteredInstance: !!ctor && el instanceof ctor,
        manifestUrl: el?.getAttribute('manifest-url') || null
      };
    });
    expect(install.defined).toBe(true);
    expect(install.isRegisteredInstance).toBe(true);
    expect(install.manifestUrl).toBe('/manifest.webmanifest');
  });
});
