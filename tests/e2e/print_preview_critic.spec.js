import { test, expect } from '@playwright/test';
import { jsPDF } from 'jspdf';

function pdf() {
  const doc = new jsPDF();
  doc.text('Print preview', 10, 10);
  return Buffer.from(doc.output('arraybuffer'));
}

for (const [width, height] of [[1440, 900], [390, 844], [320, 568]]) {
  test('print preview shows marks, badge state, footer and single close at ' + width + 'px', async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await page.locator('#pdf-upload').setInputFiles({ name: 'test.pdf', mimeType: 'application/pdf', buffer: pdf() });
    await expect(page.locator('#upload-status')).toContainText('Imported 1 of 1 pages', { timeout: 10000 });

    const modal = page.locator('#print-preview-modal');
    const ticks = page.locator('#print-preview-stage .sheet-print-crop-overlay .sheet-crop-tick');
    const open = async () => {
      await page.locator('#print-btn').dispatchEvent('click');
      await expect(modal).toBeVisible();
    };
    const setMarks = async (enabled) => {
      await page.locator('#include-guides-export').evaluate((el, value) => {
        el.checked = value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, enabled);
    };

    await open();
    await expect(ticks).toHaveCount(4);
    for (let i = 0; i < 4; i++) {
      await expect(ticks.nth(i)).toBeVisible();
    }
    await expect(page.locator('#print-preview-marks-tag')).toHaveText('Registration & Cut Marks Active');
    await expect(page.locator('#print-preview-marks-tag')).toHaveClass(/is-active/);
    await expect(page.locator('#print-preview-cancel')).toHaveCount(0);
    await expect(modal.getByRole('button', { name: /close/i })).toHaveCount(1);

    if (width <= 640) {
      const specs = page.locator('.preview-spec');
      await expect(specs).toHaveCount(3);
      const boxes = [];
      for (let i = 0; i < 3; i++) {
        boxes.push(await specs.nth(i).boundingBox());
      }
      expect(boxes[1].y).toBeGreaterThanOrEqual(boxes[0].y + boxes[0].height - 1);
      expect(boxes[2].y).toBeGreaterThanOrEqual(boxes[1].y + boxes[1].height - 1);

      const download = await page.locator('#print-preview-download-pdf').boundingBox();
      const print = await page.locator('#print-preview-confirm-print').boundingBox();
      expect(Math.abs(download.y - print.y)).toBeLessThan(1);
      for (const box of [download, print]) {
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.width).toBeGreaterThanOrEqual(44);
      }
    }

    await page.locator('#print-preview-close').click();
    await expect(modal).toBeHidden();

    await setMarks(false);
    await open();
    await expect(ticks).toHaveCount(0);
    await expect(page.locator('#print-preview-marks-tag')).toHaveText('Clean Print (Marks Off)');
    await expect(page.locator('#print-preview-marks-tag')).not.toHaveClass(/is-active/);
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();

    await setMarks(true);
    await open();
    await expect(ticks).toHaveCount(4);
    await expect(page.locator('#print-preview-marks-tag')).toHaveText('Registration & Cut Marks Active');
  });
}
