import { expect, Locator, Page } from '@playwright/test';

/**
 * Open a form's coin list the way a person does (HQ FORM-CONCEPT.md: "Change"
 * in the cost line is the one way in). The list opens on its own when the
 * page requires a decision. When it is closed, "Details" opens the cost
 * line's ledger and its "Change" opens the list; where there is no cost line,
 * the list's own fold does.
 *
 * `scope` is the page or the part of it holding one form; `list` is the
 * list's `<details>` test-id (`mint-expert`, `transfer-coin-list`,
 * `make-offer-coin-list`). Returns that `<details>`, open.
 */
export async function openCoinList(scope: Page | Locator, list: string): Promise<Locator> {
  const details = scope.getByTestId(list);
  const costSummary = scope.locator('.cost-summary');
  await expect(details.or(costSummary).first()).toBeVisible();
  if ((await details.count()) > 0 && (await details.getAttribute('open')) !== null) return details;
  if ((await costSummary.count()) > 0) {
    const change = scope.getByTestId('cost-change-coin');
    if (!(await change.isVisible())) await costSummary.click();
    await change.click();
  } else {
    await details.locator('summary').first().click();
  }
  await expect(details).toHaveAttribute('open', '');
  return details;
}
