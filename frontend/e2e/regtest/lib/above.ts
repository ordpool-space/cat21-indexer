import { expect, Locator, Page } from '@playwright/test';

interface Box { top: number; bottom: number; height: number }

/**
 * Both boxes, read in one evaluate, so they belong to the same layout and
 * scroll position: two `boundingBox()` calls can straddle a scroll or a
 * layout change and compare positions that never stood on the page together.
 */
async function boxesAtOnce(page: Page, first: Locator, second: Locator, label: string): Promise<[Box, Box]> {
  const handles = await Promise.all([first.elementHandle(), second.elementHandle()]);
  const boxes = await page.evaluate((els) => els.map((el) => {
    const r = el?.getBoundingClientRect();
    return { top: r?.top ?? 0, bottom: r?.bottom ?? 0, height: r?.height ?? 0 };
  }), handles);
  for (const box of boxes) expect(box.height, `${label}: an element has no layout box`).toBeGreaterThan(0);
  return [boxes[0], boxes[1]];
}

/** `upper` ends at or above the line where `lower` starts. */
export async function expectAbove(page: Page, upper: Locator, lower: Locator, label: string): Promise<void> {
  const [a, b] = await boxesAtOnce(page, upper, lower, label);
  expect(a.bottom, `${label}: ${JSON.stringify([a, b])}`).toBeLessThanOrEqual(b.top);
}

/** The vertical centres of both elements are less than 2 px apart. */
export async function expectSameLine(page: Page, first: Locator, second: Locator, label: string): Promise<void> {
  const [a, b] = await boxesAtOnce(page, first, second, label);
  expect(Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2), `${label}: ${JSON.stringify([a, b])}`).toBeLessThan(2);
}
