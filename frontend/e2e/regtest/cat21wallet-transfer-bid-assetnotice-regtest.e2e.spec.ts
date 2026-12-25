/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord), cat21-wallet (.crx)
 * Faked:
 *         /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 * Proves: a dirty-only funding pool on a separate-address wallet renders the transfer and place-bid
 *         asset notices naming the inscription with the CTA enabled, and the transfer picker shows the
 *         over-pay and unavailable fee states; browser errors on our pages fail each cell
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  onboardCat21Wallet,
  rpc,
  installContextErrorGuard,
  approveCat21WalletConnectPopup,
  launchWalletContext,
  installLeatherOfflineRoutes,
  installCat21WalletOrdRoutes,
  installCat21WalletApiRoutes,
  closeCat21WalletPage,
  regtestServiceUrls,
  regtestWallet,
} from 'ordpool-sdk/e2e';

import { measuredTextContrast } from './lib/measured-text-contrast';
import { openCoinList } from './lib/open-coin-list';
import { seedDirtyCoin, seedListedCat } from './lib/seed-coins';

/**
 * E2E (regtest) — cat21.space TRANSFER + PLACE-BID asset-notice path, END TO END
 * in cat21.space's own wiring, ZERO mock. The sibling of the mint asset-notice
 * lane, for the other two funding surfaces: when NO clean coin covers and the
 * wallet keeps a SEPARATE payment address (cat21-wallet does), the SDK NOTICEs
 * and PROCEEDS rather than blocking. Each page must render its asset-notice
 * naming the seeded asset and leave its CTA ENABLED — the state the old
 * expert-required path left as a disabled CTA behind a block warning. Requires
 * the asset-notice-carries-simulation SDK fix (transfer + create-bid
 * orchestrators), or `canTransfer`/the bid summary never resolve.
 *
 * WHY ITS OWN LANE (E2E_BEST_PRACTICES §7.8, widened): a dirty-only premise wants
 * its own stack. On a shared wallet, any cell that COMPLETES a transaction hands
 * change back to the same address, so appending a dirty-only cell to a lane whose
 * earlier cells transfer leaves exactly the clean-covering coin the premise says
 * cannot exist — and a fresh chain does not save you from the cell before yours.
 * Neither cell here completes a tx (both only VERIFY the notice), so on this
 * lane's fresh stack the wallet holds only dirty coins and both premises hold.
 *
 * Needs: real cat21-wallet binary + full regtest stack.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;
const MINT_PATH = '/dashboard/mint';
const TRANSFER_PATH = '/dashboard/transfer';
const PLACE_BID_PATH = '/dashboard/trade/make';

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
let extensionId: string;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({
    path: path.resolve(RESULTS_DIR, `transfer-bid-assetnotice-${name}.png`),
    fullPage: true,
  });
}

/**
 * Connect cat21-wallet via the mint page and read BOTH addresses (payment bcrt1q
 * for funding, ordinals bcrt1p for the cat). Idempotent across cells sharing the
 * beforeAll'd context.
 */
async function connectAndReadAddresses(page: Page): Promise<{ paymentAddress: string; ordinalsAddress: string }> {
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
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
  const paymentAddress = (await payEl.textContent())!.trim();
  const ordEl = page.getByTestId('wallet-ordinals-address-full');
  await expect(ordEl).toHaveText(/^bcrt1p/);
  const ordinalsAddress = (await ordEl.textContent())!.trim();
  await page.getByTestId('wallet-connected-btn').click();
  return { paymentAddress, ordinalsAddress };
}

/**
 * Wait until the NestJS backend has synced the freshly-seeded cat. The lane
 * runs the backend with a short SYNC_INTERVAL_MS, so the cat appears within
 * the per-wait bound of a sync tick.
 */
async function waitForBackendCat(catNumber: number): Promise<void> {
  await expect.poll(
    async () => (await fetch(`${BACKEND_URL}/api/cat/${catNumber}`)).status,
    { message: `backend never served /api/cat/${catNumber}` },
  ).toBe(200);
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(EXT_PATH, 'manifest.json'))) {
    throw new Error(`CAT-21 wallet extension not unpacked at ${EXT_PATH}.`);
  }
  const tip = Number(rpc('getblockcount').trim());
  if (tip < 101) {
    throw new Error(`regtest tip is ${tip} (<101). The consumer bootstrap should have matured coinbase.`);
  }

  // NO `/output` mock — the funding scan must hit the real ords the workflow
  // wired in (stock ord for inscriptions, cat21-ord for cats).
  context = await launchWalletContext({ wallet: 'cat21wallet', extensionPath: EXT_PATH });
  // The wallet's vendor backends are answered locally or aborted, and its
  // cat21-ord reads go to the regtest cat21-ord.
  await installLeatherOfflineRoutes(context);
  await installCat21WalletOrdRoutes(context);
  await installCat21WalletApiRoutes(context, { backendUrl: regtestServiceUrls().feesStub });
  browserErrorGuard = installContextErrorGuard(context);

  let [worker] = context.serviceWorkers();
  if (!worker) {
    worker = await context.waitForEvent('serviceworker');
  }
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

/**
 * TRANSFER asset-notice + all three fee states in one picker. Seeds a SPREAD of
 * dirty inscription coins bracketing the over-pay band rather than one coin at a
 * computed size: the band is [fundingRequirementSats, fundingPreferredSats), the
 * preferred edge being the PAYMENT address's own changeDustFloor (294 for
 * cat21-wallet's P2WPKH bcrt1q — NOT flat 546), so ~[fee 770, 1064) at 5 sat/vB.
 * The spread only has to BRACKET, not hit: below the requirement -> unavailable,
 * in-band -> over-pay, above the preferred -> normal. Assert the STATES are
 * present (fails LOUD ask what was found — a spread that stops bracketing
 * reds rather than green-proving nothing; do NOT re-tune to a predicted state).
 */
async function runTransferNoticeCell(): Promise<void> {
  const tag = 'transfer:notice';
  const CAT_VALUE = 546;
  const SPREAD = [600, 900, 1_100, 1_300, 1_700, 3_000, 12_000];

  const page = await context.newPage();
  const { paymentAddress: payment, ordinalsAddress: ordinals } = await connectAndReadAddresses(page);
  console.log(`[${tag}] payment=${payment} ordinals=${ordinals}`);

  const listed = await seedListedCat({ ordinalsAddress: ordinals, valueSats: CAT_VALUE });
  console.log(`[${tag}] cat: ${listed.txid}:${listed.vout} at ${ordinals}`);

  // DIRTY-ONLY: every funding coin carries an inscription -> asset-notice.
  for (const sats of SPREAD) {
    const d = await seedDirtyCoin({ asset: 'inscription', address: payment, valueSats: sats });
    console.log(`[${tag}] dirty inscription ${sats}sat ${d.outpoint} assetId=${d.assetId}`);
  }

  const recipient = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
  expect(recipient).toMatch(/^bcrt1p/);
  const transferUrl = new URL(`${FRONTEND_URL}${TRANSFER_PATH}`);
  await waitForBackendCat(listed.catNumber);
  transferUrl.searchParams.set('catNumber', String(listed.catNumber));
  transferUrl.searchParams.set('catTxid', listed.txid);
  transferUrl.searchParams.set('catVout', String(listed.vout));
  await page.goto(transferUrl.toString(), { waitUntil: 'domcontentloaded' });

  const recipientInput = page.getByTestId('transfer-recipient-input');
  await expect(recipientInput).toBeVisible();
  await recipientInput.fill(recipient);
  const manualInput = page.getByTestId('fees-picker-manual-input');
  await manualInput.fill('5');
  await manualInput.press('Tab');

  // §7.8 premise: log the payment-address UTXO set so an accumulation (never on
  // this fresh-stack lane, but the guard is cheap) is visible, not mis-diagnosed.
  const preSeed = rpc('scantxoutset', 'start', `[{"desc":"addr(${payment})"}]`);
  console.log(`[${tag}] payment-address pre-notice UTXO scan: ${preSeed.replace(/\s+/g, ' ').slice(0, 200)}`);

  const notice = page.getByTestId('transfer-asset-notice');
  await expect(
    notice,
    `no transfer-asset-notice. Suspect: (1) a clean covering coin on the payment address (§7.8 accumulation — should be impossible on this dedicated fresh-stack lane; if seen, a cell before this one completed a tx); (2) topology mis-derived — resolveFundingTopology('derive', wallet) needs both paymentAddress + ordinalsAddress; (3) the seeded coins did not classify dirty`,
  ).toBeVisible();
  await expect(notice).toContainText('Inscription');
  const transferBtn = page.getByTestId('transfer-cta');
  await expect(
    transferBtn,
    'transfer-cta must be ENABLED on asset-notice (notice-and-proceed); a disabled CTA here is the old dead-end',
  ).toBeEnabled();

  // On asset-notice the coin list rests closed (the notice names the coin):
  // the form shows the cost line, whose "Change" is the way in, and no list
  // of its own. The person opens it through "Change" to see the alternatives.
  await expect(page.locator('.cost-summary')).toBeVisible();
  await expect(page.getByTestId('transfer-coin-list')).toHaveCount(0);
  await openCoinList(page, 'transfer-coin-list');

  // The three fee states from the spread, asserted by STATE not by number.
  const states = await page.locator('[data-testid^="utxo-row-"]')
    .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-fee-state')));
  const found = `fee-states present: [${states.join(', ')}]`;
  console.log(`[${tag}] ${found}`);
  expect(states, `${found} — no OVER-PAY row: the dirty-coin spread missed [fundingRequirementSats, fundingPreferredSats); widen/densify it`).toContain('overpay');
  expect(states, `${found} — no UNAVAILABLE row: add a dirty coin strictly below fundingRequirementSats`).toContain('unavailable');

  // Contrast of the card lines a person acts on, MEASURED on the rendered page
  // (not "we used a dark colour"). This panel's contrast regressed twice; a
  // text colour dropped later goes near-white and a source check misses it.
  // The over-pay coin's fee line names the change folded into the fee (the
  // 'overpay' state asserted above); the best-fit badge is tied to no
  // fee-state, so assert it is present in its own right before measuring it,
  // or a missing recommendation reads as a generic contrast timeout. On this
  // asset-notice pool the SDK's coin carries assets, so its badge is "Best fit",
  // never "Recommended".
  const overpayMeta = '[data-fee-state="overpay"] [data-testid="utxo-fee"]';
  await expect(page.locator(overpayMeta).first()).toContainText('of change too small to send back');
  const overpayRatio = await measuredTextContrast(page, overpayMeta);
  expect(overpayRatio, `over-pay fee line contrast ${overpayRatio.toFixed(2)}:1 on the card (WCAG AA needs 4.5)`).toBeGreaterThanOrEqual(4.5);
  await expect(
    page.getByTestId('utxo-best-fit'),
    'no best-fit coin badge rendered: the picker must surface the SDK\'s pick',
  ).toHaveText('Best fit');
  const recRatio = await measuredTextContrast(page, '[data-testid="utxo-best-fit"]');
  expect(recRatio, `recommended badge contrast ${recRatio.toFixed(2)}:1 (WCAG AA needs 4.5)`).toBeGreaterThanOrEqual(4.5);
  console.log(`[${tag}] contrast: overpay=${overpayRatio.toFixed(2)}:1 recommended=${recRatio.toFixed(2)}:1`);

  // The UNAVAILABLE row is DELIBERATELY dimmed (opacity 0.55, a disabled/de-
  // emphasised state WCAG AA exempts), so its badge is NOT held to 4.5:1 and
  // measuredTextContrast REFUSES a dimmed element. Assert the intended state
  // instead: the row is dimmed AND says why it cannot be picked.
  const unavailRow = page.locator('.utxo-row-unavailable').first();
  const rowOpacity = await unavailRow.evaluate((el) => Number(getComputedStyle(el).opacity));
  expect(rowOpacity, `unavailable row opacity ${rowOpacity} (deliberate de-emphasis, expected < 1)`).toBeLessThan(1);
  await expect(unavailRow.getByTestId('utxo-disabled-reason')).toHaveText(/^Can’t be picked: too small at\s/);

  await shot(page, 'transfer-notice-three-states');

  await page.close();
}

/**
 * PLACE-BID asset-notice gate (the shared picker's three fee states are the
 * transfer cell's job — same component). A dirty-ONLY buyer funding pool must
 * render place-bid-asset-notice naming the asset and leave place-bid-cta ENABLED.
 */
async function runPlaceBidNoticeCell(): Promise<void> {
  const tag = 'place-bid:notice';
  const PRICE_SATS = 1_000;
  const CAT_VALUE = 546;
  const DIRTY_SATS = 6_000; // covers price + fee at 5 sat/vB; dirty-ONLY

  const page = await context.newPage();
  const { paymentAddress: buyerPayment } = await connectAndReadAddresses(page);
  console.log(`[${tag}] buyerPayment=${buyerPayment}`);

  const dirty = await seedDirtyCoin({ asset: 'inscription', address: buyerPayment, valueSats: DIRTY_SATS });
  console.log(`[${tag}] dirty inscription coin ${dirty.outpoint} value=${dirty.value} assetId=${dirty.assetId}`);

  const O = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const P = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const listed = await seedListedCat({ ordinalsAddress: O, valueSats: CAT_VALUE });
  await waitForBackendCat(listed.catNumber);

  await page.goto(`${FRONTEND_URL}${PLACE_BID_PATH}`, { waitUntil: 'domcontentloaded' });

  const catInput = page.getByTestId('place-bid-cat-number-input');
  await expect(catInput).toBeVisible();
  await catInput.fill(String(listed.catNumber));
  await page.getByTestId('place-bid-lookup-cta').click();
  await expect(page.getByTestId('place-bid-resolved')).toBeVisible();
  await page.getByTestId('place-bid-seller-payment-input').fill(P);
  await page.getByTestId('place-bid-price-input').fill(String(PRICE_SATS));

  const preSeed = rpc('scantxoutset', 'start', `[{"desc":"addr(${buyerPayment})"}]`);
  console.log(`[${tag}] buyer-payment pre-notice UTXO scan: ${preSeed.replace(/\s+/g, ' ').slice(0, 200)}`);

  const notice = page.getByTestId('place-bid-asset-notice');
  await expect(
    notice,
    `no place-bid-asset-notice. Suspect: (1) a clean covering coin on the buyer payment address (§7.8 accumulation — impossible on this fresh-stack lane unless a prior cell completed a tx); (2) topology mis-derived; (3) the coin did not classify dirty`,
  ).toBeVisible();
  await expect(notice).toContainText('Inscription');
  const buildBtn = page.getByTestId('place-bid-cta');
  await expect(
    buildBtn,
    'place-bid-cta must be ENABLED on asset-notice (notice-and-proceed); a disabled CTA here is the old dead-end',
  ).toBeEnabled();
  await shot(page, 'place-bid-notice');

  await page.close();
}

test('transfer asset-notice: a dirty-only pool notices + proceeds, three fee states in one picker', async () => {
  await runTransferNoticeCell();
});

test('place-bid asset-notice: a dirty-only pool notices + proceeds (CTA enabled)', async () => {
  await runPlaceBidNoticeCell();
});
