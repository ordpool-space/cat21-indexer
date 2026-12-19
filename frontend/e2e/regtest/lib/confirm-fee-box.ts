import { expect, Locator, Page } from '@playwright/test';
import { keepNumbersOnOneLine } from 'ordpool-sdk/core';

/** A line's text as rendered, the SDK's no-break spaces kept. */
const exactText = (l: Locator) => l.evaluate((el) => (el.textContent ?? '').replace(/[ \t\n\r]+/g, ' ').trim());

/**
 * A mint whose funding coin sends `name` (an asset, as the SDK names it in a
 * sentence) to the miner as fee: the SDK's sentence above one unticked box
 * with its statement (numbers kept on one line with their words, as the SDK
 * writes every statement), the mint button off. Ticks the box the way a person
 * does and waits for the button to come on.
 */
export async function confirmAssetToMiner(page: Page, name: string): Promise<void> {
  await expect.poll(() => exactText(page.getByTestId('mint-consent-reason')), { message: 'the SDK\'s sentence above the box' })
    .toBe(`The coin paying for this mint carries ${name}, which leaves your wallet with this transaction. Confirm it below to use this coin.`);
  const box = page.getByTestId('mint-consent-box');
  await expect(box).toHaveCount(1);
  expect(await exactText(page.getByTestId('mint-consent-statement'))).toBe(keepNumbersOnOneLine(`I know that ${name} goes to the miner as fee and is lost.`));
  await expect(box).not.toBeChecked();
  const mintBtn = page.getByTestId('mint-btn');
  await expect(mintBtn).toBeDisabled();
  await box.check();
  await expect(mintBtn).toBeEnabled();
}
