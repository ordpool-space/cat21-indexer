/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT), Unisat 1.7.15 (.crx, onboarded by onboardUnisat)
 * Faked:  /api/v1/fees/recommended -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 *         Unisat's wallet API -> installUnisatOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: on a one-address wallet whose only covering coins carry inscriptions, the mint, transfer and
 *         make-offer CTAs are disabled, each warning names the inscription id before any click, and each
 *         open picker lists that coin flagged as assets
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  approvalGate,
  clickApprovalAndRequireClose,
  installContextErrorGuard,
  installUnisatOfflineRoutes,
  launchWalletContext,
  onboardUnisat,
  raceApprovalPopup,
  regtestServiceUrls,
  regtestWallet,
  rpc,
  seedDirtyCoin,
  seedInscribedCoin,
  seedListedCat,
  waitForApprovalPopup,
} from 'ordpool-sdk/e2e';
import { shortId } from './lib/short-id';
import { expectSingleLine } from './lib/single-line';

/**
 * E2E (regtest): the one-address BLOCK on cat21.space's three funding pages
 * (mint, transfer, make-offer).
 *
 * Unisat keeps one address for payments and ordinals
 * (`walletInfo.paymentAddress === walletInfo.ordinalsAddress`). When the only
 * coin that covers the mint carries an inscription, the SDK returns
 * `expert-required` with cause `named-assets`, and each page must:
 *   - keep its CTA DISABLED (the gate),
 *   - show `<page>-funding-expert-required` naming the inscription id, without
 *     a click (the justification), and
 *   - keep the picker reachable with that coin listed (the way out).
 *
 * The three tests share one wallet and run in order. Each seeds a SMALLER
 * inscribed coin than the test before it, so best-fit (the smallest covering
 * coin) lands on the coin that test seeded, and no test completes a
 * transaction, so no clean change coin ever appears on the address.
 *
 * The gate and its justification are two separate assertions: a test that pins
 * only the disabled button stays green while the warning beside it disappears.
 *
 * The inscription id is the fixture's own (`seedInscribedCoin` returns it after
 * stock ord reports it under /output), never read back from the page.
 *
 * The picker shows no ★ on this coin by design: the pages star a coin only
 * when the SDK would spend it. On mint the SDK's recommended coin is read from
 * the `mint-debug-funding` marker; on every page the picker must list the
 * seeded coin, flagged `assets`.
 *
 * Every other input the CTA needs (fee rate, recipient, seller address, price)
 * is filled, so the funding verdict is the only thing holding the CTA.
 *
 * MUTATION CHECKS (throwaway branch, not CI), both run against this spec:
 *   1. Delete the `named-assets` warning block in mint.html, transfer.html and
 *      make-offer.html, gates unchanged: each warning assertion goes RED.
 *   2. Open the gates (`canMint`, `canTransfer`, `canCreateOffer` also true on
 *      `expert-required`): each disabled-CTA assertion goes RED.
 *
 * Needs: the unpacked Unisat .crx + the regtest stack with both ords.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;
const MINT_PATH = '/dashboard/mint';
const TRANSFER_PATH = '/dashboard/transfer';
const MAKE_OFFER_PATH = '/dashboard/trade/make';

/** sat/vB, typed into the fee picker so the requirement is concrete. */
const FEE_RATE = 5;

/**
 * The inscribed coin's value: covers a mint at FEE_RATE (546-sat cat output
 * plus the fee), so it is the covering candidate the SDK must rule on. It is
 * the ONLY coin on the address, so there is no clean alternative.
 */
const INSCRIBED_COIN_SATS = 20_000;

/** Transfer's inscribed coin: covers the transfer fee, smaller than the mint's. */
const TRANSFER_INSCRIBED_SATS = 12_000;

/**
 * Make-offer's inscribed coin: covers OFFER_PRICE_SATS + the cat's value + the
 * fee, smaller than transfer's.
 */
const OFFER_INSCRIBED_SATS = 6_000;
const OFFER_PRICE_SATS = 1_000;
const CAT_VALUE_SATS = 546;

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.UNISAT_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/unisat');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
/** The one address Unisat uses for payments and ordinals, read by the mint test. */
let walletAddress = '';
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

test.describe.configure({ mode: 'serial' });

async function shot(p: Page, name: string, fullPage: boolean): Promise<void> {
  await p.screenshot({
    path: path.resolve(RESULTS_DIR, `funding-guard-one-address-unisat-${name}.png`),
    fullPage,
  });
}

/** Unisat's connect approval: notification.html#/approval with a Connect button. */
const connectApproval = approvalGate({
  url: /notification\.html#\/approval/,
  control: (p) => p.getByText(/^Connect$/).first(),
});

async function approveConnectPopup(popup: Page): Promise<void> {
  await clickApprovalAndRequireClose(popup.getByText(/^Connect$/).first(), popup, { label: 'Unisat connect popup' });
}

/** The connected wallet's payment address, from the wallet popover. */
async function readPaymentAddress(page: Page): Promise<string> {
  const connectedBtn = page.getByTestId('wallet-connected-btn');
  await connectedBtn.click();
  const payEl = page.getByTestId('wallet-payment-address-full');
  await expect(payEl).toHaveText(/^bcrt1/);
  const paymentAddress = ((await payEl.textContent()) ?? '').trim();
  await connectedBtn.click();
  return paymentAddress;
}

/**
 * Open `url` with the wallet already connected; the app may restore it from
 * storage without asking Unisat, so the popup is approved only when Unisat
 * opens one.
 */
async function openConnected(page: Page, url: string): Promise<void> {
  const knownBefore = new Set(context.pages());
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const race = await raceApprovalPopup({
    context,
    knownPages: knownBefore,
    isApproval: connectApproval,
    noPopupState: page.getByTestId('wallet-connected-btn'),
  });
  if (race.outcome === 'popup') {
    await approveConnectPopup(race.page);
    await page.bringToFront();
  }
}

async function setFeeRate(page: Page): Promise<void> {
  const manualInput = page.getByTestId('fees-picker-manual-input');
  await expect(manualInput).toBeVisible();
  await manualInput.fill(String(FEE_RATE));
  await manualInput.press('Tab');
}

/**
 * The block on one page, as three separate proofs: the CTA is disabled (the
 * gate); the warning shows above it and names the seeded inscription (the
 * justification); the open picker lists the seeded coin flagged `assets`.
 */
async function assertOneAddressBlock(
  page: Page,
  opts: { prefix: 'mint' | 'transfer' | 'make-offer'; cta: string; picker: string; coin: { txid: string; vout: number }; inscriptionId: string },
): Promise<void> {
  // The gate.
  const cta = page.getByTestId(opts.cta);
  await expect(cta, `${opts.prefix}: one-address wallet with an inscription-only pool, ${opts.cta} must be disabled`).toBeDisabled();

  // The justification, visible without any click and placed above the CTA.
  const warning = page.getByTestId(`${opts.prefix}-funding-expert-required`);
  await expect(warning, `${opts.prefix}: the one-address warning must be visible before any click`).toBeVisible();
  await expect(warning).toHaveAttribute('data-cause', 'named-assets');
  const inscription = warning.getByTestId(`${opts.prefix}-funding-expert-required-inscription`);
  await expect(
    inscription,
    `${opts.prefix}: the warning must name the seeded inscription ${opts.inscriptionId}, shortened`,
  ).toHaveText(shortId(opts.inscriptionId));
  await expect(inscription).toHaveAttribute('title', opts.inscriptionId);
  const warningBox = await warning.boundingBox();
  const ctaBox = await cta.boundingBox();
  expect(warningBox, `${opts.prefix}: warning has no layout box`).not.toBeNull();
  expect(ctaBox, `${opts.prefix}: CTA has no layout box`).not.toBeNull();
  if (warningBox && ctaBox) {
    expect(warningBox.y, `${opts.prefix}: the warning must sit above the CTA`).toBeLessThan(ctaBox.y);
  }
  await warning.scrollIntoViewIfNeeded();
  await shot(page, `${opts.prefix}-01-warning-viewport`, false);
  await shot(page, `${opts.prefix}-02-warning-fullpage`, true);

  // The way out: the picker is open and lists the coin.
  const picker = page.locator(opts.picker);
  await expect(picker).toHaveAttribute('open', '');
  const row = picker.getByTestId(`utxo-row-${opts.coin.txid}-${opts.coin.vout}`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-bucket', 'assets');
  await expect(row.getByTestId(`utxo-pick-override-${opts.coin.txid}`)).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  await shot(page, `${opts.prefix}-03-picker`, false);

  // On a phone the shortened ids stay on one line.
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectSingleLine(inscription, `${opts.prefix}: the warning's inscription id at 390 px`);
  await expectSingleLine(row.locator('.utxo-id'), `${opts.prefix}: the picker row's outpoint at 390 px`);
  await warning.scrollIntoViewIfNeeded();
  await shot(page, `${opts.prefix}-04-warning-390`, false);
  await row.scrollIntoViewIfNeeded();
  await shot(page, `${opts.prefix}-05-picker-390`, false);
  if (desktop) await page.setViewportSize(desktop);

  // The gate holds while the picker is merely open.
  await expect(cta).toBeDisabled();
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(EXT_PATH, 'manifest.json'))) {
    throw new Error(`Unisat extension not unpacked at ${EXT_PATH}. The workflow's playwright-bootstrap.sh unisat step should have run first.`);
  }
  const tip = Number(rpc('getblockcount').trim());
  if (tip < 101) {
    throw new Error(`regtest tip is ${tip} (<101). The consumer bootstrap should have mined past coinbase maturity.`);
  }

  const workingDir = path.resolve(RESULTS_DIR, `unisat-one-address-user-data-dir-${process.pid}-${Date.now()}`);
  fs.mkdirSync(workingDir, { recursive: true });

  // NO `/output` mock: the scan reads the real stock ord and cat21-ord.
  context = await launchWalletContext({
    wallet: 'unisat',
    extensionPath: EXT_PATH,
    userDataDir: workingDir,
  });
  await installUnisatOfflineRoutes(context);
  browserErrorGuard = installContextErrorGuard(context);

  let [worker] = context.serviceWorkers();
  if (!worker) {
    worker = await context.waitForEvent('serviceworker');
  }
  const extensionId = worker.url().split('/')[2];

  const primer = await context.newPage();
  await onboardUnisat(primer, extensionId);
  await primer.close();
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

test('one-address wallet: an inscription-only pool disables the mint and names the inscription (unisat, real ord)', async () => {
  // ─── 1. Connect Unisat on the mint page ──────────────────────────
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('mint-cta')).toBeVisible();

  const knownBeforeConnect = new Set(context.pages());
  await page.getByTestId('wallet-connect-btn').first().click();
  const pick = page.getByTestId('wallet-pick-unisat').first();
  await expect(pick).toBeVisible();
  await pick.click();
  await approveConnectPopup(await waitForApprovalPopup({ context, knownPages: knownBeforeConnect, isApproval: connectApproval }));
  await page.bringToFront();
  await expect(page.getByTestId('wallet-connected-btn')).toBeVisible();

  const paymentAddress = await readPaymentAddress(page);
  console.log(`[one-address] payment=${paymentAddress}`);
  walletAddress = paymentAddress;

  // ─── 2. The only coin on the address carries a real inscription ──
  const inscribed = await seedInscribedCoin({ address: paymentAddress, valueSats: INSCRIBED_COIN_SATS });
  const inscribedOutpoint = `${inscribed.txid}:${inscribed.vout}`;
  console.log(`[one-address] inscribed coin ${inscribedOutpoint} value=${inscribed.value} id=${inscribed.inscriptionId}`);
  expect(inscribed.value).toBe(INSCRIBED_COIN_SATS);

  // ─── 3. Reload so the page fetches the new coin and scans it ─────
  await openConnected(page, `${FRONTEND_URL}${MINT_PATH}`);
  await setFeeRate(page);

  // The SDK's verdict: one address for everything, and its recommended coin is
  // the seeded one, which it refuses to spend.
  const debug = page.getByTestId('mint-debug-funding');
  await expect(debug).toHaveAttribute('data-pay-eq-ord', 'true');
  await expect(debug).toHaveAttribute('data-recommended-outpoint', inscribedOutpoint);
  await expect(debug).toHaveAttribute('data-status', 'expert-required');

  // ─── 4. Gate, justification, way out ─────────────────────────────
  await assertOneAddressBlock(page, {
    prefix: 'mint',
    cta: 'mint-btn',
    picker: 'details[data-testid="mint-expert"]',
    coin: inscribed,
    inscriptionId: inscribed.inscriptionId,
  });
  await page.close();
});

test('one-address wallet: an inscription-only pool disables the transfer and names the inscription (unisat, real ord)', async () => {
  expect(walletAddress, 'the mint test reads the wallet address first').toMatch(/^bcrt1/);

  // The cat to send sits on the same address as the payments.
  const cat = await seedListedCat({ ordinalsAddress: walletAddress, valueSats: CAT_VALUE_SATS });
  const inscribed = await seedDirtyCoin({ asset: 'inscription', address: walletAddress, valueSats: TRANSFER_INSCRIBED_SATS });
  console.log(`[one-address:transfer] cat ${cat.txid}:${cat.vout}, inscribed coin ${inscribed.outpoint} id=${inscribed.assetId}`);

  const recipient = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
  expect(recipient).toMatch(/^bcrt1p/);
  const transferUrl = new URL(`${FRONTEND_URL}${TRANSFER_PATH}`);
  transferUrl.searchParams.set('catTxid', cat.txid);
  transferUrl.searchParams.set('catVout', String(cat.vout));

  const page = await context.newPage();
  await openConnected(page, transferUrl.toString());
  const recipientInput = page.getByTestId('transfer-recipient-input');
  await expect(recipientInput).toBeVisible();
  await recipientInput.fill(recipient);
  await setFeeRate(page);

  await assertOneAddressBlock(page, {
    prefix: 'transfer',
    cta: 'transfer-cta',
    picker: 'section[data-testid="transfer-funding-picker-section"] details',
    coin: inscribed,
    inscriptionId: inscribed.assetId,
  });
  await page.close();
});

test('one-address wallet: an inscription-only pool disables the buy offer and names the inscription (unisat, real ord)', async () => {
  expect(walletAddress, 'the mint test reads the wallet address first').toMatch(/^bcrt1/);

  const inscribed = await seedDirtyCoin({ asset: 'inscription', address: walletAddress, valueSats: OFFER_INSCRIBED_SATS });
  // The cat on offer belongs to someone else.
  const sellerOrdinals = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const sellerPayment = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const cat = await seedListedCat({ ordinalsAddress: sellerOrdinals, valueSats: CAT_VALUE_SATS });
  console.log(`[one-address:make-offer] cat #${cat.catNumber}, inscribed coin ${inscribed.outpoint} id=${inscribed.assetId}`);
  await expect.poll(
    async () => (await fetch(`${BACKEND_URL}/api/cat/${cat.catNumber}`)).status,
    { message: `backend never served /api/cat/${cat.catNumber}` },
  ).toBe(200);

  const page = await context.newPage();
  await openConnected(page, `${FRONTEND_URL}${MAKE_OFFER_PATH}`);
  const catInput = page.getByTestId('make-offer-cat-number-input');
  await expect(catInput).toBeVisible();
  await catInput.fill(String(cat.catNumber));
  await page.getByTestId('make-offer-lookup-cta').click();
  await expect(page.getByTestId('make-offer-resolved')).toBeVisible();
  await page.getByTestId('make-offer-seller-payment-input').fill(sellerPayment);
  await page.getByTestId('make-offer-price-input').fill(String(OFFER_PRICE_SATS));
  await setFeeRate(page);

  await assertOneAddressBlock(page, {
    prefix: 'make-offer',
    cta: 'make-offer-cta',
    picker: 'section[data-testid="make-offer-funding-picker-section"] details',
    coin: inscribed,
    inscriptionId: inscribed.assetId,
  });
  await page.close();
});
