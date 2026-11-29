import { expect, Locator, Page } from '@playwright/test';

/**
 * Open a form's coin list the way a person does (HQ FORM-CONCEPT.md: "Change"
 * in the cost line is the one way in). The list shows by itself when the page
 * requires a decision; otherwise "Details" opens the cost line's ledger and
 * its "Change" opens the list, under its small heading.
 *
 * `scope` is the page or the part of it holding one form; `list` is the
 * list's test-id (`mint-expert`, `transfer-coin-list`, `make-offer-coin-list`).
 * Returns the list, visible.
 */
export async function openCoinList(scope: Page | Locator, list: string): Promise<Locator> {
  const coins = scope.getByTestId(list);
  const costSummary = scope.locator('.cost-summary');
  await expect(coins.or(costSummary).first()).toBeVisible();
  if (await coins.isVisible()) return coins;
  const change = scope.getByTestId('cost-change-coin');
  if (!(await change.isVisible())) await costSummary.click();
  await change.click();
  await expect(coins).toBeVisible();
  return coins;
}
