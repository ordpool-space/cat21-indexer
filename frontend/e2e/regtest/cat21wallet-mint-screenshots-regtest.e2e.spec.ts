/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord), cat21-wallet (.crx)
 * Faked:
 *         /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 * Proves: the mint notice, safe and over-pay funding states render (visibility asserted) and are
 *         captured as screenshots; browser errors on our pages fail the test
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { openCoinList } from './lib/open-coin-list';

import {
  onboardCat21Wallet,
  fundCommonSats,
  rpc,
  installContextErrorGuard,
  approveCat21WalletConnectPopup,
  launchWalletContext,
  installLeatherOfflineRoutes,
  installCat21WalletOrdRoutes,
  installCat21WalletApiRoutes,
  closeCat21WalletPage,
  regtestServiceUrls,
} from 'ordpool-sdk/e2e';
import { seedDirtyCoin } from './lib/seed-coins';

/**
 * E2E (regtest) — capture the cat21.space MINT funding-state screenshots the
 * maintainer reviews as the family layout pattern (cat21-wallet + cubes mirror
 * it). Real cat21-wallet, real regtest, real asset-bearing coins. Three of the
 * four cases are producible here with a separate-address wallet:
 *
 *   case1-safe    — a clean coin covers: found-funds, CTA enabled, quiet.
 *   case2-notice  — dirty-only pool, separate-address wallet: the NOTICE naming
 *                   the asset, CTA still ENABLED, both in one viewport.
 *   case5-overpay — a clean coin in the dust-cliff band: covers the mint but its
 *                   sub-dust change folds into the fee, so its row shows the
 *                   over-pay state. Asserted (not just captured) via
 *                   [data-fee-state="overpay"].
 *   case4-expert  — the funding picker open, the recommended coin labelled and
 *                   the assets NAMED.
 *
 * The fourth, case3-warning (one-address wallet, CTA disabled + picker), needs a
 * wallet where paymentAddress === ordinalsAddress, which cat21-wallet is not, so
 * it is captured separately as a forced-context browser render (the on-chain
 * proof of that case lives in ordpool's one-address regtest cells).
 *
 * This is a SCREENSHOT producer, not an assertion suite: it waits for each state
 * to render and shoots it. The behaviour is proven by the assertion specs
 * (mint-dirtycoin, mint-assetnotice).
 */

const FRONTEND_URL = regtestServiceUrls().app;
const MINT_URL = `${FRONTEND_URL}/dashboard/mint`;
const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');
const SHOT_DIR = path.resolve(RESULTS_DIR, 'mint-screenshots');

let context: BrowserContext;
let extensionId: string;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

async function shot(p: Page, name: string): Promise<void> {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await p.screenshot({ path: path.join(SHOT_DIR, `${name}.png`), fullPage: true });
}

/** Connect cat21-wallet (idempotent) and return the payment address. */
async function connectAndReadPayment(page: Page): Promise<string> {
  await page.goto(MINT_URL, { waitUntil: 'domcontentloaded' });
  const connectedBtn = page.getByTestId('wallet-connected-btn');
  const cta = page.getByTestId('mint-cta');
  await expect(connectedBtn.or(cta)).toBeVisible();
  if (!(await connectedBtn.isVisible())) {
    const knownBefore = new Set(context.pages());
    await page.getByTestId('wallet-connect-btn').first().click();
    const picker = page.getByTestId('wallet-pick-cat21wallet').first();
    await expect(picker).toBeVisible();
    await picker.click();
    await approveCat21WalletConnectPopup(context, knownBefore);
    await expect(connectedBtn).toBeVisible();
  }
  await connectedBtn.click();
  const payEl = page.getByTestId('wallet-payment-address-full');
  await expect(payEl).toHaveText(/^bcrt1q/);
  const payment = (await payEl.textContent())!.trim();
  await page.getByTestId('wallet-connected-btn').click();
  return payment;
}

/** Reload mint so the orchestrator RE-FETCHES UTXOs (it fetches on wallet-connect,
 *  not on fee change), then re-connect if the reload dropped the session. */
async function reloadMint(page: Page): Promise<void> {
  await page.goto(MINT_URL, { waitUntil: 'domcontentloaded' });
}

async function setFee(page: Page, rate: number): Promise<void> {
  const manualInput = page.getByTestId('fees-picker-manual-input');
  await expect(manualInput).toBeVisible();
  await manualInput.fill(String(rate));
  await manualInput.press('Tab');
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(EXT_PATH, 'manifest.json'))) {
    throw new Error(`CAT-21 wallet extension not unpacked at ${EXT_PATH}.`);
  }
  const tip = Number(rpc('getblockcount').trim());
  if (tip < 101) throw new Error(`regtest tip is ${tip} (<101).`);
  context = await launchWalletContext({ wallet: 'cat21wallet', extensionPath: EXT_PATH });
  // The wallet's vendor backends are answered locally or aborted, and its
  // cat21-ord reads go to the regtest cat21-ord.
  await installLeatherOfflineRoutes(context);
  await installCat21WalletOrdRoutes(context);
  await installCat21WalletApiRoutes(context, { backendUrl: regtestServiceUrls().feesStub });
  browserErrorGuard = installContextErrorGuard(context);
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  extensionId = worker.url().split('/')[2];
  const primer = await context.newPage();
  await onboardCat21Wallet(primer, extensionId);
  await closeCat21WalletPage(primer);
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

test('capture cat21.space mint funding-state screenshots', async () => {
  const page = await context.newPage();
  const payment = await connectAndReadPayment(page);
  console.log(`[screenshots] payment=${payment}`);

  // ── CASE 2: NOTICE — dirty-only pool on a separate-address wallet ──
  // A rune: it leaves the coin with the mint, so the SDK notices it. What sits
  // on the coin's first sat (an inscription, a rare sat) stays the wallet's own
  // under the new cat and is an info line instead (mint-assetnotice lane).
  const dirty = await seedDirtyCoin({ asset: 'rune', address: payment, valueSats: 12_000 });
  console.log(`[screenshots] notice: dirty rune ${dirty.outpoint} assetId=${dirty.assetId}`);
  await reloadMint(page); // orchestrator re-fetches so the seeded coin is a candidate
  await setFee(page, 5);
  const notice = page.getByTestId('mint-asset-notice');
  await expect(notice).toBeVisible();
  // Scroll the CTA into view so the notice AND the enabled button are one frame.
  await page.getByTestId('mint-btn').scrollIntoViewIfNeeded();
  await shot(page, 'case2-notice');
  console.log('[screenshots] case2-notice captured');

  // ── CASE 4: EXPERT — the funding picker, recommended coin labelled + assets named ──
  // On asset-notice the coin list stays closed (the notice names the coin);
  // "Change" opens it, and an already open list stays open.
  await openCoinList(page, 'mint-expert');
  const anyRow = page.locator('[data-testid^="utxo-row-"]').first();
  await anyRow.scrollIntoViewIfNeeded();
  await shot(page, 'case4-expert-picker');
  console.log('[screenshots] case4-expert-picker captured');

  // ── CASE 1: SAFE — add a clean coin (below the 50k auto-scan floor) ──
  await fundCommonSats(payment, 40_000 / 1e8);
  await reloadMint(page);
  await setFee(page, 5);
  const found = page.getByTestId('mint-found-funds');
  await expect(found).toBeVisible();
  await page.getByTestId('mint-btn').scrollIntoViewIfNeeded();
  await shot(page, 'case1-safe');
  console.log('[screenshots] case1-safe captured');

  // ── CASE 5: OVER-PAY — a clean coin in the DUST-CLIFF band ──────────
  // The middle fee state (the one a healthy wallet never shows by accident):
  // a coin that CAN fund but whose leftover change would land below the dust
  // floor, so those sats fold into the miner fee instead of returning. Sized
  // from the observed case4 numbers (5 sat/vB -> mint tx 765 sat; postage 546;
  // dust floor 546): 1 500 sat covers (546 + fee) yet its change (1 500 - 546 -
  // 765 = 189) is sub-dust, so it renders as the over-pay state. This is the
  // smallest covering clean coin, so it is also the recommendation.
  await fundCommonSats(payment, 1_500 / 1e8);
  await reloadMint(page);
  await setFee(page, 5);
  // A clean coin auto-covers here, so the coin list is closed; "Change" in the
  // cost line opens it.
  await openCoinList(page, 'mint-expert');
  // ASSERT the over-pay state actually rendered (not just capture a frame): the
  // [data-fee-state="overpay"] row exists only when absorbedSubDustSats > 0. If
  // the coin sizing missed the band, this reds instead of shipping a wrong shot.
  const overpayRow = page.locator('[data-fee-state="overpay"]').first();
  await expect(overpayRow).toBeVisible();
  await overpayRow.scrollIntoViewIfNeeded();
  await shot(page, 'case5-overpay');
  console.log('[screenshots] case5-overpay captured');

  await page.close();
});
