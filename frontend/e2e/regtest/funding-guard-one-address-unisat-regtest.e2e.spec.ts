/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT), Unisat 1.7.15 (.crx, onboarded by onboardUnisat)
 * Faked:  /api/v1/fees/recommended -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 *         Unisat's wallet API -> installUnisatOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: on a one-address wallet whose only covering coin carries an inscription, the mint CTA is disabled,
 *         the warning names that inscription id before any click, and the picker lists the coin the SDK names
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
  rpc,
  seedInscribedCoin,
  waitForApprovalPopup,
} from 'ordpool-sdk/e2e';

/**
 * E2E (regtest): the one-address BLOCK on cat21.space's mint page.
 *
 * Unisat keeps one address for payments and ordinals
 * (`walletInfo.paymentAddress === walletInfo.ordinalsAddress`). When the only
 * coin that covers the mint carries an inscription, the SDK returns
 * `expert-required` with cause `named-assets`, and the page must:
 *   - keep `mint-btn` DISABLED (the gate),
 *   - show `mint-funding-expert-required` naming the inscription id, without a
 *     click (the justification), and
 *   - keep the picker reachable with that coin listed (the way out).
 *
 * The gate and its justification are two separate assertions: a test that pins
 * only the disabled button stays green while the warning beside it disappears.
 *
 * The inscription id is the fixture's own (`seedInscribedCoin` returns it after
 * stock ord reports it under /output), never read back from the page.
 *
 * The picker shows no ★ on this coin by design: `recommendedOutpoint` in
 * mint.ts stars a coin only when the SDK would spend it. The SDK's recommended
 * coin is read from the `mint-debug-funding` marker, and the picker must list
 * that coin, flagged `assets`.
 *
 * MUTATION CHECKS (throwaway branch, not CI), both run against this spec:
 *   1. Delete the `named-assets` warning block in mint.html, gate unchanged:
 *      the warning assertion goes RED, the disabled-CTA assertion stays green.
 *   2. Open the gate (`canMint` also true on `expert-required`): the
 *      disabled-CTA assertion goes RED.
 *
 * Needs: the unpacked Unisat .crx + the regtest stack with both ords.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const MINT_PATH = '/dashboard/mint';

/** sat/vB, typed into the fee picker so the requirement is concrete. */
const FEE_RATE = 5;

/**
 * The inscribed coin's value: covers a mint at FEE_RATE (546-sat cat output
 * plus the fee), so it is the covering candidate the SDK must rule on. It is
 * the ONLY coin on the address, so there is no clean alternative.
 */
const INSCRIBED_COIN_SATS = 20_000;

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.UNISAT_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/unisat');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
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

  // ─── 2. The only coin on the address carries a real inscription ──
  const inscribed = await seedInscribedCoin({ address: paymentAddress, valueSats: INSCRIBED_COIN_SATS });
  const inscribedOutpoint = `${inscribed.txid}:${inscribed.vout}`;
  console.log(`[one-address] inscribed coin ${inscribedOutpoint} value=${inscribed.value} id=${inscribed.inscriptionId}`);
  expect(inscribed.value).toBe(INSCRIBED_COIN_SATS);

  // ─── 3. Reload so the page fetches the new coin and scans it ─────
  // The app may restore the wallet from storage without asking Unisat; the
  // popup is approved only when Unisat opens one.
  const knownBeforeReload = new Set(context.pages());
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  const race = await raceApprovalPopup({
    context,
    knownPages: knownBeforeReload,
    isApproval: connectApproval,
    noPopupState: page.getByTestId('wallet-connected-btn'),
  });
  if (race.outcome === 'popup') {
    await approveConnectPopup(race.page);
    await page.bringToFront();
  }

  const manualInput = page.getByTestId('fees-picker-manual-input');
  await expect(manualInput).toBeVisible();
  await manualInput.fill(String(FEE_RATE));
  await manualInput.press('Tab');

  // The SDK's verdict: one address for everything, and its recommended coin is
  // the seeded one, which it refuses to spend.
  const debug = page.getByTestId('mint-debug-funding');
  await expect(debug).toHaveAttribute('data-pay-eq-ord', 'true');
  await expect(debug).toHaveAttribute('data-recommended-outpoint', inscribedOutpoint);
  await expect(debug).toHaveAttribute('data-status', 'expert-required');

  // ─── 4. THE GATE: the CTA is disabled ────────────────────────────
  const mintBtn = page.getByTestId('mint-btn');
  await expect(mintBtn, 'one-address wallet with an inscription-only pool: mint-btn must be disabled').toBeDisabled();

  // ─── 5. THE JUSTIFICATION: the warning names the inscription ─────
  // Visible without any click, and placed above the CTA.
  const warning = page.getByTestId('mint-funding-expert-required');
  await expect(warning, 'the one-address warning must be visible before any click').toBeVisible();
  await expect(warning).toHaveAttribute('data-cause', 'named-assets');
  await expect(
    warning.getByTestId('mint-funding-expert-required-inscription'),
    `the warning must name the seeded inscription ${inscribed.inscriptionId}`,
  ).toHaveText(inscribed.inscriptionId);
  const warningBox = await warning.boundingBox();
  const mintBtnBox = await mintBtn.boundingBox();
  expect(warningBox, 'warning has no layout box').not.toBeNull();
  expect(mintBtnBox, 'mint-btn has no layout box').not.toBeNull();
  if (warningBox && mintBtnBox) {
    expect(warningBox.y, 'the warning must sit above the CTA').toBeLessThan(mintBtnBox.y);
  }
  await warning.scrollIntoViewIfNeeded();
  await shot(page, '01-warning-viewport', false);
  await shot(page, '02-warning-fullpage', true);

  // ─── 6. THE WAY OUT: the picker is open and lists that coin ──────
  const picker = page.getByTestId('mint-expert');
  await expect(picker).toHaveAttribute('open', '');
  const row = picker.getByTestId(`utxo-row-${inscribed.txid}-${inscribed.vout}`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-bucket', 'assets');
  await expect(row.getByTestId(`utxo-pick-override-${inscribed.txid}`)).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  await shot(page, '03-picker', false);

  // The gate holds while the picker is merely open.
  await expect(mintBtn).toBeDisabled();
});
