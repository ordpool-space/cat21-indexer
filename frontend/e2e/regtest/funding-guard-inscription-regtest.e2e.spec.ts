/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT), Xverse 2.3.2 (.crx, seeded user-data-dir)
 * Faked:  /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 *         Xverse's vendor backends -> installXverseOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: an inscribed funding coin is scanned against the real stock ord and lands in the assets bucket;
 *         on a separate-address wallet whose only coin it is, the guard's asset-notice row holds: the coin is
 *         the one the mint spends, the mint button is enabled, and the notice naming its inscription id is
 *         visible before any click, with no expert-required warning
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  seedInscribedCoin,
  installContextErrorGuard,
  installXverseOfflineRoutes,
  rpc,
  launchWalletContext,
  unlockXverse,
  approveXverseConnect,
  regtestServiceUrls,
} from 'ordpool-sdk/e2e';
import { shortId } from './lib/short-id';
import { openCoinList } from './lib/open-coin-list';

/**
 * E2E (regtest) — cat21.space funding-safety guard, proven REAL, no /output mock.
 *
 * The guard that stops someone spending an asset-bearing coin as a mint fee is
 * the one money-path safety net on the mint screen, and until now it was proven
 * NOWHERE: both mint specs stubbed `/output/*` to a constant clean body, so the
 * scan could not fail. This spec removes the stub and puts a coin that REALLY
 * carries an inscription in front of the picker.
 *
 * How it works:
 *   - `seedInscribedCoin` inscribes through stock ord's own wallet and sends the
 *     2 000 000-sat coin to the connected wallet's PAYMENT address, so it is a
 *     genuine funding candidate the scan is forced to rule on (a 546-sat coin
 *     might never be considered, and the guard would never be asked).
 *   - The scan reads the REAL local ords the workflow wires in: stock ord
 *     for the `inscriptions` field, cat21-ord for cats. No mock.
 *   - With a working guard the coin lands in the unsafe bucket and the
 *     asset-notice panel names the inscription. Xverse keeps a separate payment
 *     address, so a dirty-only funding pool is NOTICE-and-proceed (HQ "Never let
 *     a user spend an asset to the miners by accident", second row): the SDK
 *     spends the coin, the mint button stays enabled, and `mint-asset-notice`
 *     names the asset BEFORE any click. The one-address block (fourth row) is
 *     `funding-guard-one-address-unisat-regtest.e2e.spec.ts`.
 *
 * THE LOAD-BEARING ASSERTION is the inscription id in the asset-notice panel, NOT
 * the "asset found" badge or the "Use anyway" override. The seeded coin ALSO carries
 * a coinbase rare sat (both ords run --index-sats), so the generic badge + the
 * override fire for the rare sat too and persist even under the mutation below.
 * Only the inscription line depends on the stock ord's `inscriptions` field.
 *
 * THE MUTATION CHECK (run on a throwaway branch, not in CI): point the scanner's
 * `ordApiUrl` at cat21-ord instead of stock ord. cat21-ord runs
 * --index-cat21 and has no `inscriptions` field, so `content.inscriptionIds` is
 * empty, the "Inscription" line never renders, and the id assertion goes RED —
 * while the badge and "Use anyway" stay green on the rare sat. Verified: at
 * stock ord GREEN on the id, at cat21-ord RED on the id. Deleting the stub only makes
 * the scan run; the red under the mutation is what proves the guard reads the
 * inscription field.
 *
 * Needs: real Xverse binary + regtest stack.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const MINT_PATH = '/dashboard/mint';

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.XVERSE_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/xverse');
const SEED_USER_DATA_DIR =
  process.env.XVERSE_SEED_USER_DATA_DIR
  ?? path.resolve(__dirname, '../../test-results/xverse-seed-user-data-dir');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
let extensionId: string;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

test.describe.configure({ mode: 'serial' });

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({
    path: path.resolve(RESULTS_DIR, `funding-guard-${name}.png`),
    fullPage: true,
  });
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

  const workingDir = `${SEED_USER_DATA_DIR}.guard-${process.pid}-${Date.now()}`;
  fs.cpSync(SEED_USER_DATA_DIR, workingDir, { recursive: true });
  for (const stale of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    fs.rmSync(path.join(workingDir, stale), { force: true });
  }

  // NO `/output` mock — the whole point of this spec is that the scan hits the
  // real local ords (stock ord for inscriptions, cat21-ord for cats)
  // that the workflow wired into the frontend config.
  context = await launchWalletContext({
    wallet: 'xverse',
    extensionPath: EXT_PATH,
    userDataDir: workingDir,
  });
  await installXverseOfflineRoutes(context);
  // Fails a test on any uncaught exception, console.error or failed request on
  // a page of ours. A test that provokes one declares it with expectBrowserError.
  browserErrorGuard = installContextErrorGuard(context);

  let [worker] = context.serviceWorkers();
  if (!worker) {
    worker = await context.waitForEvent('serviceworker');
  }
  extensionId = worker.url().split('/')[2];
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

test('funding-safety guard: an inscribed-only pool on a separate-address wallet is spent only under a notice naming the inscription, shown before any click (real ord, no mock)', async () => {
  // ─── 1. Unlock the Xverse vault ─────────────────────────────────
  const primer = await unlockXverse(context, extensionId);
  await primer.close();

  // ─── 2. Connect Xverse, read the payment address (before funding) ─
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  const cta = page.getByTestId('mint-cta');
  await expect(cta).toBeVisible();

  await approveXverseConnect(context, async () => {
    await page.getByTestId('wallet-connect-btn').first().click();
    await page.getByTestId('wallet-pick-xverse').first().click();
  });

  // Payment address from the empty-state (no funds yet → mint-no-utxos).
  const noUtxos = page.getByTestId('mint-no-utxos');
  await expect(noUtxos).toBeVisible();
  const paymentCode = noUtxos.locator('code').first();
  await expect(paymentCode).toHaveText(/^bcrt1q/);
  const paymentAddress = (await paymentCode.textContent())!.trim();
  console.log(`[guard] payment=${paymentAddress}`);

  // ─── 3. Seed a REAL inscribed coin as the funding candidate ──────
  const inscribed = await seedInscribedCoin({ address: paymentAddress });
  const inscribedOutpoint = `${inscribed.txid}:${inscribed.vout}`;
  console.log(`[guard] inscribed coin ${inscribedOutpoint} value=${inscribed.value} id=${inscribed.inscriptionId}`);

  // ─── 4. Reload mint; the scan now runs against the real ords ─────
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });

  // Open the coin list and find the seeded coin's row.
  await openCoinList(page, 'mint-expert');
  // The shared picker keys each row by IDENTITY (data-testid utxo-row-<txid>-<vout>).
  const seededRow = page.getByTestId(`utxo-row-${inscribed.txid}-${inscribed.vout}`);
  await expect(seededRow).toBeVisible();
  await shot(page, '01-picker');

  // ─── 5. The coin is a covering candidate above AUTO_SCAN_MAX_VALUE_SAT = 50k ──
  // seedInscribedCoin sizes the coin at 2M sat to be a genuine funding candidate.
  // The recommendation force-scans EVERY covering coin for content (any size, so
  // the asset-to-miner guard can never auto-spend an unscanned coin), and the
  // picker reads that one shared scan: this chunky asset coin lands in 'assets'
  // from a live round-trip to the REAL stock ord, with no manual Scan step. The
  // bucket state lives in the [data-bucket] attribute (identity stays in the
  // test-id), so it is directly assertable.
  await expect(seededRow).toHaveAttribute('data-bucket', 'assets');

  // ─── 5b. The guard's asset-notice row, before any click ──────────
  // Premise first: the seeded coin is the payment address's only coin, so the
  // pool is dirty-only. A regtest wallet reused across local runs holds more.
  await expect(
    page.locator('[data-testid^="utxo-row-"]'),
    'premise: the payment address holds only the seeded inscribed coin; a reused regtest wallet holds more, reset the regtest chain',
  ).toHaveCount(1);
  // The justification: the notice above the button names the inscription,
  // visible without any click.
  const noticeBeforeClick = page.getByTestId('mint-asset-notice');
  await expect(noticeBeforeClick).toBeVisible();
  await expect(noticeBeforeClick.getByTestId('mint-asset-notice-inscription')).toHaveAttribute('title', inscribed.inscriptionId);
  // The gate: separate payment address, so the mint proceeds on the noticed
  // coin, and that coin is the SDK's choice. No expert-required block.
  await expect(page.getByTestId('mint-btn')).toBeEnabled();
  // An asset coin the SDK spends is its best fit, never "Recommended".
  await expect(seededRow.getByTestId('utxo-best-fit')).toHaveText('Best fit');
  await expect(page.getByTestId('mint-funding-expert-required')).toHaveCount(0);

  // ─── 6. Supporting checks (fire on the rare sat too — NOT the proof) ─
  // The row bids "Use anyway", not auto-selected.
  const overrideBtn = seededRow.locator('.utxo-pick-override');
  await expect(overrideBtn).toBeVisible();

  // ─── 7. Override, then read the asset-notice panel ───────────────
  await overrideBtn.click();
  const notice = page.getByTestId('mint-asset-notice');
  await expect(notice).toBeVisible();
  await shot(page, '02-notice');

  // ─── 7. THE PROOF: the inscription-specific line, full id ────────
  // Populated only from content.inscriptionIds, which only the stock ord's
  // `inscriptions` field produces. Under the cat21-ord mutation this is empty and
  // the assertion goes RED, while the badge + override above stay green on the
  // coin's rare sat. That red is the guard's proof.
  await expect(notice).toContainText('Inscription');
  const inscriptionLink = notice.getByTestId('mint-asset-notice-inscription');
  await expect(inscriptionLink).toHaveText(`Inscription ${shortId(inscribed.inscriptionId)}`);
  await expect(inscriptionLink).toHaveAttribute('title', inscribed.inscriptionId);

});
