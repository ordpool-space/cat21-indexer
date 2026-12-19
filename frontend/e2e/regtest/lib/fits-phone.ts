import { expect, Locator, Page } from '@playwright/test';

/** The phone width the family checks against. */
const PHONE = { width: 390, height: 844 };

/**
 * At a phone's width, every element `locator` matches ends inside the
 * screen, and the page does not scroll sideways: a statement carrying a full
 * inscription id or a full address wraps instead of widening the page. The
 * viewport goes back to what it was.
 */
export async function expectFitsPhone(page: Page, locator: Locator, label: string): Promise<void> {
  const before = page.viewportSize();
  await page.setViewportSize(PHONE);
  try {
    const count = await locator.count();
    expect(count, `${label}: nothing to measure`).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) {
      const right = await locator.nth(i).evaluate((el) => el.getBoundingClientRect().right);
      expect(right, `${label} #${i + 1} ends at ${right.toFixed(0)} px on a ${PHONE.width} px screen`).toBeLessThanOrEqual(PHONE.width);
    }
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth, `${label}: the page is ${scrollWidth} px wide on a ${PHONE.width} px screen`).toBeLessThanOrEqual(PHONE.width);
  } finally {
    if (before) await page.setViewportSize(before);
  }
}
