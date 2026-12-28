import { expect, Locator, Page } from '@playwright/test';

/** The phone widths the family checks against: a common one and the two narrow ones. */
const PHONE_WIDTHS = [390, 360, 320];
const PHONE_HEIGHT = 844;

/**
 * At every phone width, every element `locator` matches ends inside the
 * screen, and the page does not scroll sideways: a statement carrying a full
 * inscription id or a full address wraps instead of widening the page. The
 * viewport goes back to what it was.
 */
export async function expectFitsPhone(page: Page, locator: Locator, label: string): Promise<void> {
  const before = page.viewportSize();
  try {
    for (const width of PHONE_WIDTHS) {
      await page.setViewportSize({ width, height: PHONE_HEIGHT });
      const count = await locator.count();
      expect(count, `${label}: nothing to measure`).toBeGreaterThan(0);
      for (let i = 0; i < count; i++) {
        const right = await locator.nth(i).evaluate((el) => el.getBoundingClientRect().right);
        expect(right, `${label} #${i + 1} ends at ${right.toFixed(0)} px on a ${width} px screen`).toBeLessThanOrEqual(width);
      }
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth, `${label}: the page is ${scrollWidth} px wide on a ${width} px screen`).toBeLessThanOrEqual(width);
    }
  } finally {
    if (before) await page.setViewportSize(before);
  }
}
