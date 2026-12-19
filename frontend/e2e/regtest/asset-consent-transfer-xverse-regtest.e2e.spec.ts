/**
 * @test-kind e2e
 * Real:   built frontend, bitcoind regtest, ordpool-electrs, cat21-ord, ord-stock, cat21-indexer backend,
 *         Xverse 2.3.2 (.crx, seeded user-data-dir)
 * Faked:  /api/v1/fees/precise -> fees-electrs-stub (static DEFAULT_FEES); every other /api/* path is proxied to the
 *         real electrs. Xverse's vendor backends -> installXverseOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: asset-safety matrix rows 1 and 2 on Xverse, from the cat's page by clicks to the broadcast. A cat
 *         coin that also carries an inscription on another sat goes to a foreign address only after the box
 *         with the SDK's statement is ticked, and the recipient then holds the cat and the inscription at
 *         their offsets, at the coin's old value. The same coin sent to the wallet's own ordinals address
 *         needs no box and stays whole there.
 *
 * THE MUTATION CHECK (throwaway branch): row 1: the box starts ticked and the page confirms the request
 * by itself; row 1 goes red at `not.toBeChecked`. Row 2: the page hands the SDK the payment
 * address as the ordinals address, so the own ordinals address reads as foreign; row 2 goes red at
 * `expectNoConsent`.
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  approveXverseConnect,
  approveXverseSignPopup,
  fundCommonSats,
  installContextErrorGuard,
  installXverseOfflineRoutes,
  launchWalletContext,
  regtestServiceUrls,
  regtestWallet,
  rpc,
  unlockXverse,
} from 'ordpool-sdk/e2e';
import { keepNumbersOnOneLine } from 'ordpool-sdk/core';

import { expectNoConsent, expectWholeCoinAt, openTransferFromCatPage, tickConsent, transferTxid } from './lib/consent-transfer';
import { seedSatUnit } from './lib/sat-unit-fixtures';

const FRONTEND_URL = regtestServiceUrls().app;

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.XVERSE_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/xverse');
const SEED_USER_DATA_DIR =
  process.env.XVERSE_SEED_USER_DATA_DIR
  ?? path.resolve(__dirname, '../../test-results/xverse-seed-user-data-dir');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
let extensionId: string;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;
let wallet: { paymentAddress: string; ordinalsAddress: string };

// Not serial: row 2 runs even when row 1 fails, so each row's mutant shows where it breaks.

function bitcoindAddress(type: 'bech32' | 'bech32m'): string {
  return rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', type).trim();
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
  const workingDir = `${SEED_USER_DATA_DIR}.consent-transfer-${process.pid}-${Date.now()}`;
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
  const connected = page.getByTestId('wallet-connected-btn');
  await connected.click();
  wallet = {
    paymentAddress: await addressShown(page, 'wallet-payment-address-full', /^bcrt1q/),
    ordinalsAddress: await addressShown(page, 'wallet-ordinals-address-full', /^bcrt1p/),
  };
  await connected.click();
  await page.close();
  expect(wallet.paymentAddress).toMatch(/^bcrt1q/);
  expect(wallet.ordinalsAddress).toMatch(/^bcrt1p/);
  // Clean coins for the transfers' fees.
  await fundCommonSats(wallet.paymentAddress, 0.02);
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

async function signAndBroadcast(page: Page, name: string): Promise<string> {
  const knownPages = new Set(context.pages());
  await page.getByTestId('transfer-cta').click();
  await approveXverseSignPopup({ context, knownPages });
  const txid = await transferTxid(page);
  await page.screenshot({ path: path.resolve(RESULTS_DIR, `consent-transfer-${name}-success.png`), fullPage: true });
  return txid;
}

test('row 1: a cat coin with an inscription on another sat goes to a foreign address only after the box is ticked, and the recipient holds all of it', async () => {
  const unit = await seedSatUnit('other-sat', wallet.ordinalsAddress);
  console.log(`[row1] unit ${JSON.stringify(unit)}`);
  const recipient = bitcoindAddress('bech32m');

  const page = await context.newPage();
  await openTransferFromCatPage(page, unit, recipient);
  await tickConsent(page, [keepNumbersOnOneLine(`I know that Inscription ${unit.inscriptionIds[0]} goes to the recipient (${recipient}).`)]);
  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'consent-transfer-row1-ticked.png'), fullPage: true });

  const txid = await signAndBroadcast(page, 'row1');
  const after = await expectWholeCoinAt(txid, unit, recipient);
  console.log(`[row1] at the recipient: ${JSON.stringify(after)}`);
  await page.close();
});

test("row 2: the same coin sent to the wallet's own ordinals address needs no box and stays whole there", async () => {
  const unit = await seedSatUnit('other-sat', wallet.ordinalsAddress);
  console.log(`[row2] unit ${JSON.stringify(unit)}`);

  const page = await context.newPage();
  await openTransferFromCatPage(page, unit, wallet.ordinalsAddress);
  await expectNoConsent(page);
  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'consent-transfer-row2-no-box.png'), fullPage: true });

  const txid = await signAndBroadcast(page, 'row2');
  const after = await expectWholeCoinAt(txid, unit, wallet.ordinalsAddress);
  console.log(`[row2] at the own address: ${JSON.stringify(after)}`);
  await page.close();
});
