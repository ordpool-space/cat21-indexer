/**
 * @test-kind e2e
 * Real:   built frontend, bitcoind regtest, ordpool-electrs, cat21-ord, ord-stock, cat21-indexer backend,
 *         Xverse 2.3.2 (.crx, seeded user-data-dir)
 * Faked:  /api/v1/fees/precise -> fees-electrs-stub (static DEFAULT_FEES); every other /api/* path is proxied to the
 *         real electrs. Xverse's vendor backends -> installXverseOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: on a wallet with a separate payment address, the coins of the ordinals address (a cat and an
 *         inscription, each large enough to fund) are never offered as funding: the coin lists of mint,
 *         transfer and place-bid, each opened by clicks from its entry page, hold the payment address's clean
 *         coin and nothing from the ordinals address
 *
 * Asset-safety matrix row 12: with a separate payment address, the funding cases on an asset coin (rows 8
 * to 11) cannot be reached, because the pages read funding coins from the payment address only. This spec
 * is the evidence that the list does not offer them; do not delete it as redundant with the dropped-selection
 * unit seams, which cover only the cat being sent.
 *
 * THE MUTATION CHECK (throwaway branch): let the pages read funding coins from the ordinals address. The
 * ordinals coins then show as rows and the `toHaveCount(0)` on their outpoints goes red, on each page.
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  approveXverseConnect,
  fundCommonSats,
  installContextErrorGuard,
  installXverseOfflineRoutes,
  launchWalletContext,
  regtestServiceUrls,
  regtestWallet,
  rpc,
  unlockXverse,
} from 'ordpool-sdk/e2e';
import { openCoinList } from './lib/open-coin-list';
import { seedInscribedCoin, seedListedCat } from './lib/seed-coins';

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.XVERSE_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/xverse');
const SEED_USER_DATA_DIR =
  process.env.XVERSE_SEED_USER_DATA_DIR
  ?? path.resolve(__dirname, '../../test-results/xverse-seed-user-data-dir');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

/** Large enough to fund any of the three actions, so a page that read the ordinals address would list it. */
const FUNDABLE_SATS = 300_000;

let context: BrowserContext;
let extensionId: string;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

test.describe.configure({ mode: 'serial' });

function bitcoindAddress(type: 'bech32' | 'bech32m'): string {
  return rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', type).trim();
}

async function waitForBackendCat(catNumber: number): Promise<void> {
  await expect.poll(
    async () => (await fetch(`${BACKEND_URL}/api/cat/${catNumber}`)).status,
    { message: `backend never served /api/cat/${catNumber}` },
  ).toBe(200);
}

/** The full address the wallet popover shows, read once it is rendered. */
async function addressShown(page: Page, testid: string, shape: RegExp): Promise<string> {
  const el = page.getByTestId(testid);
  await expect(el).toHaveText(shape);
  return ((await el.textContent()) ?? '').trim();
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(EXT_PATH, 'manifest.json'))) {
    throw new Error(`Xverse extension not unpacked at ${EXT_PATH}. The workflow's playwright-bootstrap.sh xverse step should have run first.`);
  }
  if (!fs.existsSync(path.join(SEED_USER_DATA_DIR, 'Default'))) {
    throw new Error(`Xverse seed user-data-dir missing at ${SEED_USER_DATA_DIR}. The SDK globalSetup should have produced it.`);
  }
  const tip = Number(rpc('getblockcount').trim());
  if (tip < 101) {
    throw new Error(`regtest tip is ${tip} (<101). The consumer bootstrap should have mined past coinbase maturity.`);
  }

  const workingDir = `${SEED_USER_DATA_DIR}.ordinals-address-${process.pid}-${Date.now()}`;
  fs.cpSync(SEED_USER_DATA_DIR, workingDir, { recursive: true });
  for (const stale of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    fs.rmSync(path.join(workingDir, stale), { force: true });
  }

  context = await launchWalletContext({ wallet: 'xverse', extensionPath: EXT_PATH, userDataDir: workingDir });
  await installXverseOfflineRoutes(context);
  browserErrorGuard = installContextErrorGuard(context);

  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  extensionId = worker.url().split('/')[2];
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

/** The rows of the open coin list, and each ordinals-address coin absent from it. */
async function expectOnlyPaymentCoins(page: Page, list: string, clean: string, ordinalsCoins: string[]): Promise<void> {
  const coins = await openCoinList(page, list);
  // The list has rendered its rows: a count of 0 read before that proves nothing.
  await expect(coins.locator('[data-testid^="utxo-row-"]').first()).toBeVisible();
  for (const outpoint of ordinalsCoins) {
    await expect(coins.getByTestId(`utxo-row-${outpoint}`), `ordinals-address coin ${outpoint} is offered on ${list}`).toHaveCount(0);
  }
  await expect(coins.getByTestId(`utxo-row-${clean}`)).toHaveCount(1);
  await expect(coins.locator('[data-testid^="utxo-row-"]'), `${list} offers only the payment address's coin`).toHaveCount(1);
}

test('separate payment address: the cat and inscription coins of the ordinals address are never offered on mint, transfer or place-bid', async () => {
  const primer = await unlockXverse(context, extensionId);
  await primer.close();

  const page = await context.newPage();
  await page.goto(FRONTEND_URL, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('nav-mint').first().click();
  await expect(page.getByTestId('mint-cta')).toBeVisible();
  await approveXverseConnect(context, async () => {
    await page.getByTestId('wallet-connect-btn').first().click();
    await page.getByTestId('wallet-pick-xverse').first().click();
  });
  await expect(page.getByTestId('mint-no-utxos'), 'premise: the Xverse payment address starts empty; a reused regtest chain holds coins, reset it').toBeVisible();

  const connected = page.getByTestId('wallet-connected-btn');
  await connected.click();
  const paymentAddress = await addressShown(page, 'wallet-payment-address-full', /^bcrt1q/);
  const ordinalsAddress = await addressShown(page, 'wallet-ordinals-address-full', /^bcrt1p/);
  await connected.click();
  expect(paymentAddress).toMatch(/^bcrt1q/);
  expect(ordinalsAddress).toMatch(/^bcrt1p/);
  expect(ordinalsAddress, 'premise: Xverse keeps a separate payment address').not.toBe(paymentAddress);

  // The ordinals address: a cat to send, a second cat and an inscription, both large enough to fund.
  const sent = await seedListedCat({ ordinalsAddress, valueSats: 546 });
  const bigCat = await seedListedCat({ ordinalsAddress, valueSats: FUNDABLE_SATS });
  const inscribed = await seedInscribedCoin({ address: ordinalsAddress, valueSats: FUNDABLE_SATS });
  // A cat of someone else, for the bid.
  const foreign = await seedListedCat({ ordinalsAddress: bitcoindAddress('bech32m'), valueSats: 546 });
  // The payment address: one clean coin. fundCommonSats waits for electrs and both ords at the new tip.
  await fundCommonSats(paymentAddress, 0.01);
  const cleanUtxos = JSON.parse(rpc('scantxoutset', 'start', JSON.stringify([`addr(${paymentAddress})`]))) as { unspents: Array<{ txid: string; vout: number }> };
  expect(cleanUtxos.unspents, 'premise: the payment address holds exactly one coin').toHaveLength(1);
  const clean = `${cleanUtxos.unspents[0].txid}-${cleanUtxos.unspents[0].vout}`;
  const ordinalsCoins = [sent, bigCat, inscribed].map((c) => `${c.txid}-${c.vout}`);
  console.log(`[ordinals-address] payment=${paymentAddress} clean=${clean} ordinals=${ordinalsAddress} coins=${ordinalsCoins.join(',')}`);
  for (const n of [sent.catNumber, bigCat.catNumber, foreign.catNumber]) await waitForBackendCat(n);

  // Mint: header nav, then the coin list.
  await page.goto(FRONTEND_URL, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('nav-mint').first().click();
  await expectOnlyPaymentCoins(page, 'mint-expert', clean, ordinalsCoins);
  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'funding-ordinals-address-01-mint.png'), fullPage: true });

  // Transfer: the cat's page, Send, a recipient, then the coin list.
  await page.goto(`${FRONTEND_URL}/cat/${sent.catNumber}`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('cat-action-send').click();
  await page.getByTestId('transfer-recipient-input').fill(bitcoindAddress('bech32m'));
  await expectOnlyPaymentCoins(page, 'transfer-coin-list', clean, ordinalsCoins);
  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'funding-ordinals-address-02-transfer.png'), fullPage: true });

  // Place-bid: someone else's cat, Buy, the seller's payment address and a price, then the coin list.
  await page.goto(`${FRONTEND_URL}/cat/${foreign.catNumber}`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('cat-action-buy').click();
  await expect(page.getByTestId('place-bid-resolved')).toBeVisible();
  await page.getByTestId('place-bid-seller-payment-input').fill(bitcoindAddress('bech32'));
  await page.getByTestId('place-bid-price-input').fill('1000');
  await expectOnlyPaymentCoins(page, 'place-bid-coin-list', clean, ordinalsCoins);
  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'funding-ordinals-address-03-place-bid.png'), fullPage: true });
});
