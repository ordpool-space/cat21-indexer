import { expect, Page } from '@playwright/test';
import {
  getTx,
  mineBlocks,
  regtestServiceUrls,
  waitForEsploraSync,
  waitForOrdStockSync,
  waitForOrdSync,
  waitForTxConfirmed,
} from 'ordpool-sdk/e2e';

import { expectFitsPhone } from './fits-phone';
import { readSatUnit, SatUnit } from './sat-unit-fixtures';

/**
 * Sending a cat coin from its own page, the way a person does (asset-safety
 * matrix rows 1 and 2): /cat/<n>, Send, the recipient, then the box if the SDK
 * asks for one, then the button, the wallet's signature and the broadcast.
 * After it, the whole coin is read back from cat21-ord and stock ord.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;

export async function waitForBackendCat(catNumber: number): Promise<void> {
  await expect.poll(
    async () => (await fetch(`${BACKEND_URL}/api/cat/${catNumber}`)).status,
    { message: `backend never served /api/cat/${catNumber}` },
  ).toBe(200);
}

/** Mine one block and wait until rbitcoin and both ords have it and `txid` is confirmed. */
export async function confirmed(txid: string): Promise<void> {
  const tip = mineBlocks(1);
  await waitForEsploraSync(tip);
  await waitForTxConfirmed(txid);
  await waitForOrdSync(tip);
  await waitForOrdStockSync(tip);
}

/** Open the transfer form from the cat's page and type the recipient. */
export async function openTransferFromCatPage(page: Page, unit: SatUnit, recipient: string): Promise<void> {
  await waitForBackendCat(unit.catNumbers[0]);
  await page.goto(`${FRONTEND_URL}/cat/${unit.catNumbers[0]}`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('cat-action-send').click();
  await expect(page).toHaveURL(/\/dashboard\/transfer\?/);
  await page.getByTestId('transfer-recipient-input').fill(recipient);
}

/**
 * The box for what leaves with the coin: shown unticked with exactly
 * `statements`, which wrap on a phone (a full address), and beside them
 * exactly the inscriptions `fullIds`, each with the id in full that its
 * statement shortens; the button disabled until it is ticked, enabled after.
 */
export async function tickConsent(page: Page, { statements, fullIds }: { statements: string[]; fullIds: string[] }): Promise<void> {
  const box = page.getByTestId('transfer-consent-box');
  const cta = page.getByTestId('transfer-cta');
  await expect(box).toBeVisible();
  await expect(box).not.toBeChecked();
  await expect(page.getByTestId('transfer-consent-statement')).toHaveText(statements);
  await expectFitsPhone(page, page.getByTestId('transfer-consent-statement'), 'the box statement');
  const named = page.getByTestId('transfer-consent-counts').getByText(/^\s*Inscription [0-9a-f]{64}i\d+\s*$/);
  await expect(named).toHaveText(fullIds.map((id) => `Inscription ${id}`));
  for (const line of await named.all()) await expectFitsPhone(page, line, 'the full id beside the statement');
  await expect(cta).toBeDisabled();
  await box.check();
  await expect(cta).toBeEnabled();
}

/** No box at all, and the button enabled: nothing leaves that needs a confirmation. */
export async function expectNoConsent(page: Page): Promise<void> {
  await expect(page.getByTestId('transfer-cta')).toBeEnabled();
  await expect(page.getByTestId('transfer-consent')).toHaveCount(0);
  await expect(page.getByTestId('transfer-error')).toHaveCount(0);
}

/** The txid in the success card's explorer link; the page's error line fails with its text. */
export async function transferTxid(page: Page): Promise<string> {
  const card = page.getByTestId('transfer-success');
  const error = page.getByTestId('transfer-error');
  await expect(card.or(error)).toBeVisible();
  if (await error.isVisible()) throw new Error(`transfer: the click was refused: ${await error.innerText()}`);
  const href = await card.locator('a').first().getAttribute('href');
  const match = href?.match(/\/tx\/([0-9a-f]{64})/);
  if (!match) throw new Error(`no txid in the success link ${href}`);
  return match[1];
}

/** "<txid>:<vout>:<offset>" -> offset. */
function offsetOf(satpoint: string): number {
  return Number(satpoint.split(':')[2]);
}

/**
 * Output 0 of `txid` pays `address` at the coin's old value (the cat coin is
 * never resized) and carries every cat and inscription of `unit` at the same
 * offsets, read from cat21-ord and stock ord. A lockTime-21 transfer may add
 * its bonus cat on the first sat; that is allowed, nothing is lost.
 */
export async function expectWholeCoinAt(txid: string, unit: SatUnit, address: string): Promise<SatUnit> {
  await confirmed(txid);
  const tx = await getTx(txid);
  expect(tx.vout[0].scriptpubkey_address, 'output 0 pays the expected address').toBe(address);
  expect(tx.vout[0].value, 'the cat coin keeps its value').toBe(unit.value);
  const after = await readSatUnit(txid, 0, tx.vout[0].value);
  for (const n of unit.catNumbers) expect(after.catNumbers, `cat21-ord: Cat #${n} on output 0`).toContain(n);
  expect(after.inscriptionIds, 'stock ord: the inscriptions on output 0').toEqual(expect.arrayContaining(unit.inscriptionIds));
  expect(after.satpoints.map(offsetOf), 'every asset keeps its offset').toEqual(unit.satpoints.map(offsetOf));
  return after;
}
