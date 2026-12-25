/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT), Unisat 1.7.15 (.crx, onboarded by onboardUnisat)
 * Faked:  /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 *         Unisat's wallet API -> installUnisatOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: on a one-address wallet whose covering coins carry inscriptions, the mint, transfer and
 *         place-bid CTAs are disabled, each warning names the inscription id before any click, and each
 *         open picker lists that coin flagged as assets; a mint coin whose only inscription sits on the
 *         landing sat (it stays in output 0 at the wallet's own address) is used, with the information
 *         line and no warning, no notice and no box
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import { keepNumbersOnOneLine } from 'ordpool-sdk/core';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  installContextErrorGuard,
  installUnisatOfflineRoutes,
  launchWalletContext,
  onboardUnisat,
  regtestServiceUrls,
  regtestWallet,
  rpc,
} from 'ordpool-sdk/e2e';
import { expectAbove } from './lib/above';
import { landingRareInSentence } from './lib/landing-rare-sat';
import { shortId } from './lib/short-id';
import { expectSingleLine } from './lib/single-line';
import { connectUnisat, openWithUnisat } from './lib/unisat-connect';
import { waitForBackendCat } from './lib/consent-transfer';
import { seedDirtyCoin, seedInscribedCoin, seedListedCat } from './lib/seed-coins';

/**
 * E2E (regtest): the one-address BLOCK on cat21.space's three funding pages
 * (mint, transfer, place-bid).
 *
 * Unisat keeps one address for payments and ordinals
 * (`walletInfo.paymentAddress === walletInfo.ordinalsAddress`). When the
 * covering coin carries an inscription that does not stay on the sat the new
 * cat goes onto, the SDK returns `expert-required` with cause `named-assets`,
 * and each page must:
 *   - keep its CTA DISABLED (the gate),
 *   - show `<page>-funding-expert-required` naming the inscription id, without
 *     a click (the justification), and
 *   - keep the picker reachable with that coin listed (the way out).
 *
 * One mint coin is not blocked: its only inscription sits on the landing sat,
 * so it stays in output 0 under the new cat at the wallet's own address
 * (HQ CLAUDE.md, funding table). The mint is enabled with the SDK's
 * information line, and nothing warns.
 *
 * The four tests share one wallet and run in order. Each seeds a SMALLER
 * inscribed coin than the test before it, so best-fit (the smallest covering
 * coin) lands on the coin that test seeded, and no test completes a
 * transaction, so no clean change coin ever appears on the address. The
 * blocked mint runs before the landing mint: once the landing coin is on the
 * address, the SDK prefers it for a mint over any coin it would block.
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
 *      place-bid.html, gates unchanged: each warning assertion goes RED.
 *   2. Open the gates (`canMint`, `canTransfer`, `canCreateBid` also true on
 *      `expert-required`): each disabled-CTA assertion goes RED.
 *
 * Needs: the unpacked Unisat .crx + the regtest stack with both ords.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;
const MINT_PATH = '/dashboard/mint';
const TRANSFER_PATH = '/dashboard/transfer';
const PLACE_BID_PATH = '/dashboard/trade/make';

/** sat/vB, typed into the fee picker so the requirement is concrete. */
const FEE_RATE = 5;

/**
 * The inscribed coin's value: covers a mint at FEE_RATE (546-sat cat output
 * plus the fee), so it is the covering candidate the SDK must rule on. It is
 * the ONLY coin on the address, so there is no clean alternative.
 */
const INSCRIBED_COIN_SATS = 20_000;

/**
 * Where the blocked mint coin's inscription sits: past the 546-sat cat output,
 * so it is not on the landing sat. Not 546, the value of the coin the SDK
 * helper inscribes before moving it.
 */
const INSCRIPTION_AWAY_AT = 5_000;

/** The landing mint's coin: covers the mint, smaller than the blocked mint's, larger than transfer's. */
const LANDING_INSCRIBED_SATS = 16_000;

/** Transfer's inscribed coin: covers the transfer fee, smaller than the mint's. */
const TRANSFER_INSCRIBED_SATS = 12_000;

/**
 * Place-bid's inscribed coin: covers BID_PRICE_SATS + the cat's value + the
 * fee, smaller than transfer's.
 */
const BID_INSCRIBED_SATS = 6_000;
const BID_PRICE_SATS = 1_000;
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
  opts: { prefix: 'mint' | 'transfer' | 'place-bid'; cta: string; picker: string; coin: { txid: string; vout: number }; inscriptionId: string },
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
  ).toHaveText(`Inscription ${shortId(opts.inscriptionId)}`);
  await expect(inscription).toHaveAttribute('title', opts.inscriptionId);
  await expectAbove(page, warning, cta, `${opts.prefix}: the warning must sit above the CTA`);
  await warning.scrollIntoViewIfNeeded();
  await shot(page, `${opts.prefix}-01-warning-viewport`, false);
  await shot(page, `${opts.prefix}-02-warning-fullpage`, true);

  // The way out: the coin list shows by itself and lists the coin.
  const picker = page.locator(opts.picker);
  await expect(picker.getByTestId('utxo-picker-list')).toBeVisible();
  const row = picker.getByTestId(`utxo-row-${opts.coin.txid}-${opts.coin.vout}`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-bucket', 'assets');
  await expect(row.getByTestId(`utxo-pick-override-${opts.coin.txid}`)).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  await shot(page, `${opts.prefix}-03-picker`, false);

  // On a phone the shortened ids stay on one line.
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectSingleLine(inscription.locator('.short-id'), `${opts.prefix}: the warning's inscription id at 390 px`);
  await expectSingleLine(row.getByTestId('utxo-outpoint').locator('.short-id'), `${opts.prefix}: the picker row's outpoint at 390 px`);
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

test('one-address wallet: an inscription away from the landing sat disables the mint and names the inscription (unisat, real ord)', async () => {
  // ─── 1. Connect Unisat on the mint page ──────────────────────────
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('mint-cta')).toBeVisible();
  const paymentAddress = await connectUnisat(context, page);
  console.log(`[one-address] payment=${paymentAddress}`);
  walletAddress = paymentAddress;

  // ─── 2. The only coin on the address carries a real inscription, ──
  //        away from the sat the new cat goes onto
  const inscribed = await seedInscribedCoin({ address: paymentAddress, valueSats: INSCRIBED_COIN_SATS, inscriptionAt: INSCRIPTION_AWAY_AT });
  const inscribedOutpoint = `${inscribed.txid}:${inscribed.vout}`;
  console.log(`[one-address] inscribed coin ${inscribedOutpoint} value=${inscribed.value} id=${inscribed.inscriptionId} at ${inscribed.satpoint}`);
  expect(inscribed.value).toBe(INSCRIBED_COIN_SATS);
  expect(inscribed.satpoint).toBe(`${inscribedOutpoint}:${INSCRIPTION_AWAY_AT}`);

  // ─── 3. Reload so the page fetches the new coin and scans it ─────
  await openWithUnisat(context, page, `${FRONTEND_URL}${MINT_PATH}`);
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
    picker: '[data-testid="mint-expert"]',
    coin: inscribed,
    inscriptionId: inscribed.inscriptionId,
  });
  await page.close();
});

test('one-address wallet: an inscription that stays on the landing sat is used for the mint, with the information line only (unisat, real ord)', async () => {
  expect(walletAddress, 'the blocked mint test reads the wallet address first').toMatch(/^bcrt1/);

  // The inscription on the coin's first sat: the new cat goes onto it, and it
  // stays in output 0 at the wallet's own address.
  const inscribed = await seedInscribedCoin({ address: walletAddress, valueSats: LANDING_INSCRIBED_SATS });
  const inscribedOutpoint = `${inscribed.txid}:${inscribed.vout}`;
  console.log(`[one-address:landing] inscribed coin ${inscribedOutpoint} value=${inscribed.value} id=${inscribed.inscriptionId}`);
  expect(inscribed.satpoint).toBe(`${inscribedOutpoint}:0`);

  const page = await context.newPage();
  await openWithUnisat(context, page, `${FRONTEND_URL}${MINT_PATH}`);
  await setFeeRate(page);

  // The SDK's verdict: one address, and the landing coin is spent.
  const debug = page.getByTestId('mint-debug-funding');
  await expect(debug).toHaveAttribute('data-pay-eq-ord', 'true');
  await expect(debug).toHaveAttribute('data-recommended-outpoint', inscribedOutpoint);
  await expect(debug).toHaveAttribute('data-status', 'asset-notice');

  // The gate: open.
  await expect(page.getByTestId('mint-btn')).toBeEnabled();

  // The justification: the SDK's information line names the inscription.
  const landingRare = await landingRareInSentence(inscribedOutpoint);
  const info = page.getByTestId('mint-landing-info-line');
  await expect(info).toHaveCount(1);
  await expect
    .poll(() => info.first().evaluate((el) => (el.textContent ?? '').replace(/[ \t\n\r]+/g, ' ').trim()))
    .toBe(
      landingRare
        ? keepNumbersOnOneLine(`The new cat is minted on the sat of Inscription ${shortId(inscribed.inscriptionId)}, which is also ${landingRare}. Neither is lost: both stay yours, and the sat now also carries the new cat.`)
        : keepNumbersOnOneLine(`The new cat is minted on the sat of Inscription ${shortId(inscribed.inscriptionId)}. It is not lost: it stays yours and now also carries the new cat.`),
    );

  // Information, not a warning: no block, no notice, no box.
  await expect(page.getByTestId('mint-funding-expert-required')).toHaveCount(0);
  await expect(page.getByTestId('mint-asset-notice')).toHaveCount(0);
  await expect(page.getByTestId('mint-consent-box')).toHaveCount(0);
  await info.first().scrollIntoViewIfNeeded();
  await shot(page, 'mint-landing-01-info', false);
  await page.close();
});

test('one-address wallet: an inscription-only pool disables the transfer and names the inscription (unisat, real ord)', async () => {
  expect(walletAddress, 'the blocked mint test reads the wallet address first').toMatch(/^bcrt1/);

  // The cat to send sits on the same address as the payments.
  const cat = await seedListedCat({ ordinalsAddress: walletAddress, valueSats: CAT_VALUE_SATS });
  const inscribed = await seedDirtyCoin({ asset: 'inscription', address: walletAddress, valueSats: TRANSFER_INSCRIBED_SATS });
  console.log(`[one-address:transfer] cat ${cat.txid}:${cat.vout}, inscribed coin ${inscribed.outpoint} id=${inscribed.assetId}`);

  const recipient = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
  expect(recipient).toMatch(/^bcrt1p/);
  const transferUrl = new URL(`${FRONTEND_URL}${TRANSFER_PATH}`);
  await waitForBackendCat(cat.catNumber);
  transferUrl.searchParams.set('catNumber', String(cat.catNumber));
  transferUrl.searchParams.set('catTxid', cat.txid);
  transferUrl.searchParams.set('catVout', String(cat.vout));

  const page = await context.newPage();
  await openWithUnisat(context, page, transferUrl.toString());
  const recipientInput = page.getByTestId('transfer-recipient-input');
  await expect(recipientInput).toBeVisible();
  await recipientInput.fill(recipient);
  await setFeeRate(page);

  await assertOneAddressBlock(page, {
    prefix: 'transfer',
    cta: 'transfer-cta',
    picker: '[data-testid="transfer-coin-list"]',
    coin: inscribed,
    inscriptionId: inscribed.assetId,
  });
  await page.close();
});

test('one-address wallet: an inscription-only pool disables the bid and names the inscription (unisat, real ord)', async () => {
  expect(walletAddress, 'the blocked mint test reads the wallet address first').toMatch(/^bcrt1/);

  const inscribed = await seedDirtyCoin({ asset: 'inscription', address: walletAddress, valueSats: BID_INSCRIBED_SATS });
  // The cat on bid belongs to someone else.
  const sellerOrdinals = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const sellerPayment = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const cat = await seedListedCat({ ordinalsAddress: sellerOrdinals, valueSats: CAT_VALUE_SATS });
  console.log(`[one-address:place-bid] cat #${cat.catNumber}, inscribed coin ${inscribed.outpoint} id=${inscribed.assetId}`);
  await expect.poll(
    async () => (await fetch(`${BACKEND_URL}/api/cat/${cat.catNumber}`)).status,
    { message: `backend never served /api/cat/${cat.catNumber}` },
  ).toBe(200);

  const page = await context.newPage();
  await openWithUnisat(context, page, `${FRONTEND_URL}${PLACE_BID_PATH}`);
  const catInput = page.getByTestId('place-bid-cat-number-input');
  await expect(catInput).toBeVisible();
  await catInput.fill(String(cat.catNumber));
  await page.getByTestId('place-bid-lookup-cta').click();
  await expect(page.getByTestId('place-bid-resolved')).toBeVisible();
  await page.getByTestId('place-bid-seller-payment-input').fill(sellerPayment);
  await page.getByTestId('place-bid-price-input').fill(String(BID_PRICE_SATS));
  await setFeeRate(page);

  await assertOneAddressBlock(page, {
    prefix: 'place-bid',
    cta: 'place-bid-cta',
    picker: '[data-testid="place-bid-coin-list"]',
    coin: inscribed,
    inscriptionId: inscribed.assetId,
  });
  await page.close();
});
