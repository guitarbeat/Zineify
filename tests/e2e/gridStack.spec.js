import { test, expect } from '@playwright/test';

test.describe('GridStack Layout', () => {
  test('recovers from invalid JSON in localStorage', async ({ page }) => {
    // Navigate to the page
    await page.goto('/');

    // Set invalid JSON for the layout
    await page.evaluate(() => {
      localStorage.setItem('zine-grid-v8', '{ bad_json ');
    });

    // Reload to trigger loadLayout
    await page.reload();

    // Verify layout loaded default grid items despite bad JSON
    const items = await page.locator('.grid-stack-item').count();
    expect(items).toBeGreaterThan(0);
  });

  test('handles localStorage.setItem error during layout save without throwing uncaught exceptions', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto('/');

    // Mock localStorage.setItem to throw QuotaExceededError when grid layout key is set
    await page.evaluate(() => {
      const origSetItem = window.localStorage.setItem.bind(window.localStorage);
      window.localStorage.setItem = (key, val) => {
        if (key.includes('zine-grid')) {
          throw new DOMException('QuotaExceededError: Storage quota exceeded', 'QuotaExceededError');
        }
        return origSetItem(key, val);
      };

      // Trigger change event on grid element which calls saveLayout
      const gridEl = document.querySelector('.grid-stack');
      if (gridEl && gridEl.gridstack) {
        gridEl.gridstack._triggerEvent('change');
      }
    });

    // Ensure no unhandled storage error reached window page error handler
    const storageErrorOccurred = pageErrors.some((msg) => msg.includes('QuotaExceededError'));
    expect(storageErrorOccurred).toBe(false);
  });

  test("detects grid overlaps correctly using spatial grid algorithm", async ({ page }) => {
    await page.goto("/");

    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      if (typeof fn !== "function") {
        return { error: "window.__layoutHasOverlaps is not a function" };
      }

      // 1. Standard grid non-overlapping (12 nodes, <= 32 cols)
      const stdClean = Array.from({ length: 12 }, (_, i) => ({
        id: `n${i}`,
        x: (i % 4) * 3,
        y: Math.floor(i / 4) * 2,
        w: 3,
        h: 2
      }));

      // 2. Standard grid overlapping
      const stdOverlap = [
        ...Array.from({ length: 11 }, (_, i) => ({
          id: `n${i}`,
          x: (i % 4) * 3,
          y: Math.floor(i / 4) * 2,
          w: 3,
          h: 2
        })),
        { id: "n11", x: 1, y: 1, w: 3, h: 2 }
      ];

      // 3. Wide grid non-overlapping (> 32 cols)
      const wideClean = Array.from({ length: 12 }, (_, i) => ({
        id: `n${i}`,
        x: i * 4,
        y: 0,
        w: 4,
        h: 2
      }));

      // 4. Wide grid overlapping
      const wideOverlap = [
        ...Array.from({ length: 11 }, (_, i) => ({
          id: `n${i}`,
          x: i * 4,
          y: 0,
          w: 4,
          h: 2
        })),
        { id: "n11", x: 2, y: 0, w: 4, h: 2 }
      ];

      return {
        stdClean: fn(stdClean),
        stdOverlap: fn(stdOverlap),
        wideClean: fn(wideClean),
        wideOverlap: fn(wideOverlap)
      };
    });

    expect(result.error).toBeUndefined();
    expect(result.stdClean).toBe(false);
    expect(result.stdOverlap).toBe(true);
    expect(result.wideClean).toBe(false);
    expect(result.wideOverlap).toBe(true);
  });

  test("handles non-array JSON structures in localStorage gracefully", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      localStorage.setItem("zine-grid-v8", JSON.stringify({ not: "an array" }));
    });
    await page.reload();
    const items = await page.locator(".grid-stack-item").count();
    expect(items).toBeGreaterThan(0);
  });

  test("handles array with malformed item objects in localStorage safely", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      localStorage.setItem("zine-grid-v8", JSON.stringify([
        "not an object",
        null,
        { id: "brand", x: "invalid", y: -5, w: Infinity, h: NaN },
        { id: "canvas", x: 0, y: 3, w: 9, h: 10 }
      ]));
    });
    await page.reload();
    const items = await page.locator(".grid-stack-item").count();
    expect(items).toBeGreaterThan(0);
  });


  test('initGridStack exports window global helpers', async ({ page }) => {
    await page.goto('/');

    const result = await page.evaluate(() => {
      const gridEl = document.querySelector('.grid-stack');
      return {
        hasGridEl: !!gridEl,
        hasReset: typeof window.__resetPanelLayout === 'function',
        hasSetVSplitAxis: typeof window.__setVSplitAxis === 'function',
        hasOverlaps: typeof window.__layoutHasOverlaps === 'function'
      };
    });

    expect(result.hasGridEl).toBe(true);
    expect(result.hasReset).toBe(true);
    expect(result.hasSetVSplitAxis).toBe(true);
    expect(result.hasOverlaps).toBe(true);
  });

  test('initGridStack handles missing grid element safely', async ({ page }) => {
    await page.goto('/');

    const result = await page.evaluate(() => {
      const gridEl = document.querySelector('.grid-stack');
      if (gridEl) {
        gridEl.remove();
      }

      const returned = typeof window.__initGridStack === 'function' ? window.__initGridStack() : 'missing';

      return {
        returnedUndefined: returned === undefined,
        hasReset: typeof window.__resetPanelLayout === 'function',
        hasOverlaps: typeof window.__layoutHasOverlaps === 'function'
      };
    });

    expect(result.returnedUndefined).toBe(true);
    expect(result.hasReset).toBe(true);
    expect(result.hasOverlaps).toBe(true);
  });

  test('__resetPanelLayout resets vsplit layout state to defaults', async ({ page }) => {
    await page.goto('/');

    const result = await page.evaluate(() => {
      const workspace = document.getElementById('vsplit-workspace');
      const initialFraction = Number(workspace?.style.getPropertyValue('--vsplit-fraction'));

      const hasAxisSetter = typeof window.__setVSplitAxis === 'function';
      const hasFractionSetter = typeof window.__setVSplitFraction === 'function';
      const hasReset = typeof window.__resetPanelLayout === 'function';
      if (hasAxisSetter) {
        window.__setVSplitAxis('horizontal');
      }
      if (hasFractionSetter) {
        window.__setVSplitFraction(0.45);
      }

      const beforeRaw = localStorage.getItem('zine-vsplit-state-v2');
      const before = beforeRaw ? JSON.parse(beforeRaw) : null;

      if (hasReset) {
        window.__resetPanelLayout();
      }

      const raw = localStorage.getItem('zine-vsplit-state-v2');
      return {
        hasAxisSetter,
        hasFractionSetter,
        hasReset,
        initialFraction,
        before,
        after: raw ? JSON.parse(raw) : null,
        domAxis: workspace?.getAttribute('data-vsplit-axis') || null,
        domFraction: Number(workspace?.style.getPropertyValue('--vsplit-fraction'))
      };
    });

    expect(result.hasAxisSetter).toBe(true);
    expect(result.hasFractionSetter).toBe(true);
    expect(result.hasReset).toBe(true);
    expect(result.before).not.toBeNull();
    expect(result.before.axis).toBe('horizontal');
    expect(result.before.fraction).toBeCloseTo(0.45, 2);
    expect(result.after).not.toBeNull();
    expect(result.after.axis).toBe('vertical');
    expect(result.after.activeTab).toBe('upload');
    // Reset should restore the split used on first load, not a different leftover fraction.
    expect(result.initialFraction).toBeCloseTo(0.76, 2);
    expect(result.after.fraction).toBeCloseTo(result.initialFraction, 2);
    expect(result.domAxis).toBe('vertical');
    expect(result.domFraction).toBeCloseTo(result.initialFraction, 2);
  });

});
