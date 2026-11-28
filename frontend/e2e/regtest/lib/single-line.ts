import { expect, Locator } from '@playwright/test';

/**
 * The element renders on one line: an inline element that wraps reports one
 * client rect per line, so a shortened identifier that still breaks shows up
 * as more than one.
 */
export async function expectSingleLine(locator: Locator, label: string): Promise<void> {
  const lines = await locator.evaluate((el) => el.getClientRects().length);
  expect(lines, `${label} wraps over ${lines} lines`).toBe(1);
}
