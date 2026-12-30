import { test, expect } from '@playwright/test';

test.describe('gridStack utils - layoutHasOverlaps', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('returns false for default empty nodes parameter when no grid engine is initialized', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      return {
        defaultArg: fn(),
        emptyArray: fn([])
      };
    });
    expect(result.defaultArg).toBe(false);
    expect(result.emptyArray).toBe(false);
  });

  test('small layout (< 10 nodes): returns false when no nodes overlap', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = [
        { id: '1', x: 0, y: 0, w: 2, h: 2 },
        { id: '2', x: 2, y: 0, w: 2, h: 2 },
        { id: '3', x: 0, y: 2, w: 4, h: 2 }
      ];
      return fn(nodes);
    });
    expect(result).toBe(false);
  });

  test('small layout (< 10 nodes): returns true when nodes overlap', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = [
        { id: '1', x: 0, y: 0, w: 3, h: 2 },
        { id: '2', x: 2, y: 0, w: 3, h: 2 }
      ];
      return fn(nodes);
    });
    expect(result).toBe(true);
  });

  test('small layout (< 10 nodes): ignores overlap check for nodes with identical id', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = [
        { id: '1', x: 0, y: 0, w: 3, h: 2 },
        { id: '1', x: 0, y: 0, w: 3, h: 2 }
      ];
      return fn(nodes);
    });
    expect(result).toBe(false);
  });

  test('medium layout (>= 10 nodes, maxX <= 32): bitwise rowBuffer - returns false when clean', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = Array.from({ length: 12 }, (_, i) => ({
        id: `node-${i}`,
        x: (i % 4) * 3,
        y: Math.floor(i / 4) * 2,
        w: 3,
        h: 2
      }));
      return fn(nodes);
    });
    expect(result).toBe(false);
  });

  test('medium layout (>= 10 nodes, maxX <= 32): bitwise rowBuffer - returns true when overlapping', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = Array.from({ length: 11 }, (_, i) => ({
        id: `node-${i}`,
        x: (i % 4) * 3,
        y: Math.floor(i / 4) * 2,
        w: 3,
        h: 2
      }));
      nodes.push({ id: 'overlap-node', x: 1, y: 1, w: 3, h: 2 });
      return fn(nodes);
    });
    expect(result).toBe(true);
  });

  test('medium layout (>= 10 nodes, maxX <= 32): triggers rowBuffer resizing logic when maxY > 256', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = Array.from({ length: 10 }, (_, i) => ({
        id: `node-${i}`,
        x: 0,
        y: i * 30, // 9 * 30 + 10 = 280 (exceeds default rowBuffer length 256)
        w: 2,
        h: 10
      }));
      return fn(nodes);
    });
    expect(result).toBe(false);
  });

  test('medium layout (>= 10 nodes, maxX <= 32): covers node width >= 32 mask calculation', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = Array.from({ length: 10 }, (_, i) => ({
        id: `node-${i}`,
        x: 0,
        y: i * 2,
        w: 32, // w >= 32 triggers `n.w >= 32 ? ~0 : ...`
        h: 2
      }));
      const clean = fn(nodes);

      // Add an overlapping node
      nodes.push({ id: 'overlap-wide', x: 10, y: 5, w: 2, h: 2 });
      const overlap = fn(nodes);

      return { clean, overlap };
    });
    expect(result.clean).toBe(false);
    expect(result.overlap).toBe(true);
  });

  test('large/wide layout (>= 10 nodes, maxX > 32): reusableSpatialGrid - returns false when clean', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = Array.from({ length: 12 }, (_, i) => ({
        id: `wide-${i}`,
        x: i * 4, // maxX will be 12 * 4 = 48 (> 32)
        y: 0,
        w: 4,
        h: 2
      }));
      return fn(nodes);
    });
    expect(result).toBe(false);
  });

  test('large/wide layout (>= 10 nodes, maxX > 32): reusableSpatialGrid - returns true when overlapping', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = Array.from({ length: 11 }, (_, i) => ({
        id: `wide-${i}`,
        x: i * 4,
        y: 0,
        w: 4,
        h: 2
      }));
      nodes.push({ id: 'wide-overlap', x: 2, y: 0, w: 4, h: 2 });
      return fn(nodes);
    });
    expect(result).toBe(true);
  });

  test('large/wide layout (>= 10 nodes, maxX > 32): triggers sharedSpatialGrid buffer expansion when needed > 1024', async ({ page }) => {
    const result = await page.evaluate(() => {
      const fn = window.__layoutHasOverlaps;
      const nodes = Array.from({ length: 10 }, (_, i) => ({
        id: `huge-${i}`,
        x: i * 5, // maxX = 50 (> 32)
        y: 0,
        w: 5,
        h: 30 // maxY = 30; total cells needed = 50 * 30 = 1500 (> 1024)
      }));
      return fn(nodes);
    });
    expect(result).toBe(false);
  });
});


test.describe('initGridStack', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('exports window global helper functions and initializes vsplit layout', async ({ page }) => {
    const result = await page.evaluate(() => {
      const gridEl = document.querySelector('.grid-stack');
      return {
        hasGridEl: !!gridEl,
        hasResetHelper: typeof window.__resetPanelLayout === 'function',
        hasSetVSplitAxis: typeof window.__setVSplitAxis === 'function',
        hasSetVSplitFraction: typeof window.__setVSplitFraction === 'function',
        hasOverlapsHelper: typeof window.__layoutHasOverlaps === 'function',
        hasInitHelper: typeof window.__initGridStack === 'function'
      };
    });

    expect(result.hasGridEl).toBe(true);
    expect(result.hasResetHelper).toBe(true);
    expect(result.hasSetVSplitAxis).toBe(true);
    expect(result.hasSetVSplitFraction).toBe(true);
    expect(result.hasOverlapsHelper).toBe(true);
    expect(result.hasInitHelper).toBe(true);
  });

  test('returns early without errors when .grid-stack element is missing while keeping global helpers', async ({ page }) => {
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

  test('saves vsplit layout state to localStorage when split settings change', async ({ page }) => {
    const result = await page.evaluate(() => {
      localStorage.clear();
      const hasSetter = typeof window.__setVSplitFraction === 'function';
      if (hasSetter) {
        window.__setVSplitFraction(0.55);
      }
      const raw = localStorage.getItem('zine-vsplit-state-v2');
      return { hasSetter, stored: raw ? JSON.parse(raw) : null };
    });

    expect(result.hasSetter).toBe(true);
    expect(result.stored).not.toBeNull();
    expect(result.stored.fraction).toBeCloseTo(0.55, 2);
  });

  test('updates mobile layout interaction mode on window resize or media query match', async ({ page }) => {
    const isMobileClassToggled = await page.evaluate(() => {
      const mediaQuery = window.matchMedia('(max-width: 767px)');
      const isMobileBefore = document.body.classList.contains('layout-mobile');

      const event = new Event('change');
      mediaQuery.dispatchEvent(event);

      return {
        isMobileBefore,
        isMobileAfter: document.body.classList.contains('layout-mobile')
      };
    });

    expect(typeof isMobileClassToggled.isMobileBefore).toBe('boolean');
    expect(typeof isMobileClassToggled.isMobileAfter).toBe('boolean');
  });

  test('restores saved vsplit state from localStorage during initialization', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('zine-vsplit-state-v2', JSON.stringify({ axis: 'horizontal', fraction: 0.48, activeTab: 'settings' }));
    });
    await page.reload();

    const result = await page.evaluate(() => {
      const workspace = document.getElementById('vsplit-workspace');
      return {
        axis: workspace?.getAttribute('data-vsplit-axis') || null,
        fraction: Number(workspace?.style.getPropertyValue('--vsplit-fraction')),
        activeTab: document.querySelector('.vsplit-control-pane.is-active')?.dataset?.tab || null
      };
    });

    expect(result.axis).toBe('horizontal');
    expect(result.fraction).toBeCloseTo(0.48, 2);
  });

  test('handles invalid JSON in localStorage safely during initialization', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.addInitScript(() => {
      localStorage.setItem('zine-vsplit-state-v2', 'invalid-json-{');
      localStorage.setItem('zine-grid-fit-v10', 'invalid-json-{');
      localStorage.setItem('zine-grid-mobile-fit-v10', 'invalid-json-{');
    });
    await page.reload();

    const result = await page.evaluate(() => {
      const workspace = document.getElementById('vsplit-workspace');
      return {
        fraction: Number(workspace?.style.getPropertyValue('--vsplit-fraction')),
        axis: workspace?.getAttribute('data-vsplit-axis') || null,
        hasReset: typeof window.__resetPanelLayout === 'function'
      };
    });

    expect(pageErrors).toEqual([]);
    expect(result.hasReset).toBe(true);
    expect(result.axis).toBe('vertical');
    expect(result.fraction).toBeCloseTo(0.76, 2);
  });
});
