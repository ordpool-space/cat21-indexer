/**
 * @test-kind e2e
 * Real:   built frontend, bitcoind regtest, rbitcoin, cat21-ord, ord-stock, cat21-indexer backend,
 *         Xverse 2.3.2 (.crx, seeded user-data-dir)
 * Faked:  /api/v1/fees/precise -> fees-esplora-stub (static DEFAULT_FEES); every other /api/* path is proxied to the
 *         real rbitcoin. Xverse's vendor backends -> installXverseOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: asset-safety matrix rows 1 and 2 on Xverse, from the cat's page by clicks to the broadcast. A cat
 *         coin that also carries an inscription on another sat goes to a foreign address only after the box
 *         with the SDK's statement is ticked, and the recipient then holds the cat and the inscription at
 *         their offsets, at the coin's old value. The same coin sent to the wallet's own ordinals address
 *         needs no box and stays whole there. A coin spent in the mempool since the page previewed it
 *         (sent from a second tab) is refused at the click with the SDK's sentence, before Xverse is asked.
 *         Twelve inscriptions on the coin are one counted statement; its list, open before the box is ticked,
 *         links every one of them.
 *
 * THE MUTATION CHECK (throwaway branch): row 1: the box starts ticked and the page confirms the request
 * by itself; row 1 goes red at `not.toBeChecked`. Row 2: the page hands the SDK the payment
 * address as the ordinals address, so the own ordinals address reads as foreign; row 2 goes red at
 * `expectNoConsent`. Row 3: the transfer page drops the SDK's error line; row 3 goes red at the sentence.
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

import { shortId } from './lib/short-id';
import { expectNoConsent, expectWholeCoinAt, openTransferFromCatPage, tickConsent, transferTxid } from './lib/consent-transfer';
import { expectFitsPhone } from './lib/fits-phone';
import { CROWDED_INSCRIPTIONS, seedSatUnit } from './lib/sat-unit-fixtures';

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
  await tickConsent(page, {
    statements: [keepNumbersOnOneLine(`I know that Inscription ${shortId(unit.inscriptionIds[0])} goes to the recipient (${recipient}).`)],
    fullIds: [unit.inscriptionIds[0]],
  });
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
  // The inscription sits on another sat, so the line above the list speaks of the coin.
  await expect(page.getByTestId('transfer-sat-assets')).toContainText('Everything on this coin moves together to the recipient:');
  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'consent-transfer-row2-no-box.png'), fullPage: true });

  const txid = await signAndBroadcast(page, 'row2');
  const after = await expectWholeCoinAt(txid, unit, wallet.ordinalsAddress);
  console.log(`[row2] at the own address: ${JSON.stringify(after)}`);
  await page.close();
});

test('row 3: a cat coin sent from another tab is refused as spent at the click, and the wallet is not asked', async () => {
  const unit = await seedSatUnit('other-sat', wallet.ordinalsAddress);
  console.log(`[row3] unit ${JSON.stringify(unit)}`);

  // Two tabs on the same coin, both previewed while it is unspent.
  const stale = await context.newPage();
  await openTransferFromCatPage(stale, unit, wallet.ordinalsAddress);
  await expectNoConsent(stale);
  const page = await context.newPage();
  await openTransferFromCatPage(page, unit, wallet.ordinalsAddress);
  await expectNoConsent(page);

  const txid = await signAndBroadcast(page, 'row3');
  // Spent in the mempool only: no block is mined, so both ords still list the
  // coin and rbitcoin alone knows.
  await expect.poll(
    async () => (await fetch(`${regtestServiceUrls().esplora}/tx/${unit.txid}/outspend/${unit.vout}`)).json(),
    { message: 'rbitcoin sees the spend in its mempool' },
  ).toMatchObject({ spent: true, txid, status: { confirmed: false } });

  const openPages = context.pages().length;
  await stale.bringToFront();
  await stale.getByTestId('transfer-cta').click();
  await expect(stale.getByTestId('transfer-error')).toHaveText('This coin has already been spent, so it cannot be moved.');
  await expect(stale.getByTestId('transfer-cta')).toBeDisabled();
  expect(context.pages().length, 'no Xverse popup opened').toBe(openPages);
  await stale.screenshot({ path: path.resolve(RESULTS_DIR, 'consent-transfer-row3-spent.png'), fullPage: true });
  await expectFitsPhone(stale, stale.getByTestId('transfer-error'), 'the spent sentence');
  await stale.setViewportSize({ width: 390, height: 844 });
  await stale.getByTestId('transfer-error').scrollIntoViewIfNeeded();
  await stale.screenshot({ path: path.resolve(RESULTS_DIR, 'consent-transfer-row3-spent-390.png') });

  await expectWholeCoinAt(txid, unit, wallet.ordinalsAddress);
  await stale.close();
  await page.close();
});

test('row 4: twelve inscriptions beside the cat are one counted statement, and its list names every one before the box', async () => {
  const unit = await seedSatUnit('crowded', wallet.ordinalsAddress);
  console.log(`[row4] unit ${JSON.stringify(unit)}`);
  const recipient = bitcoindAddress('bech32m');

  const page = await context.newPage();
  await openTransferFromCatPage(page, unit, recipient);
  const box = page.getByTestId('transfer-consent-box');
  await expect(box).not.toBeChecked();
  const count = page.getByTestId('transfer-consent-counts').getByTestId('asset-line-count');
  await expect(count).toHaveText(`${CROWDED_INSCRIPTIONS}\u00a0inscriptions`);
  await count.click();
  const listed = page.getByTestId('transfer-consent-counts').getByTestId('asset-line-item').locator('a');
  await expect(listed).toHaveCount(CROWDED_INSCRIPTIONS);
  // The full ids, as stock ord reports them on the coin, each linked to its inscription.
  expect((await listed.evaluateAll((links) => links.map((a) => a.getAttribute('title') ?? ''))).sort()).toEqual([...unit.inscriptionIds].sort());
  for (const id of unit.inscriptionIds) {
    await expect(page.getByTestId('transfer-consent-counts').locator(`a[title="${id}"]`)).toHaveAttribute('href', new RegExp(`artifact=${id}$`));
  }
  await expect(box, 'opening the list ticks nothing').not.toBeChecked();
  await expect(page.getByTestId('transfer-cta')).toBeDisabled();
  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'consent-transfer-row4-list.png'), fullPage: true });
  await expectFitsPhone(page, page.getByTestId('transfer-consent'), 'the box with its open list');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('transfer-consent').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'consent-transfer-row4-list-390.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });

  await tickConsent(page, { statements: [keepNumbersOnOneLine(`I know that ${CROWDED_INSCRIPTIONS} inscriptions on this coin go to the recipient (${recipient}).`)], fullIds: [] });
  const txid = await signAndBroadcast(page, 'row4');
  await expectWholeCoinAt(txid, unit, recipient);
  await page.close();
});
