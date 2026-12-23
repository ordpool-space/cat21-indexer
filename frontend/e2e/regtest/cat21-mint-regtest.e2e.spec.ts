/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-indexer backend (E2E_APP_BACKEND_PORT, syncing
 *         from the fees stub), Xverse 2.3.2 (.crx, seeded user-data-dir)
 * Faked:  fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest), written in the stub, not captured:
 *         /api/v1/fees/precise (static DEFAULT_FEES) and ord /output for both ord URLs; every other
 *         /api/* path is proxied to the real electrs
 *         context route on every /output/<outpoint> -> CAPTURED_CLEAN_OUTPUT_BODY (lib/captured-clean-output: the SDK's
 *         cleanOutputFixture, real ord and cat21-ord answers for one clean regtest coin)
 *         page route on /output/<outpoint> for one outpoint -> catOutputFixture (ordpool-sdk/core, via lib/mocked-cat-inscription), plus its /inscription
 *         page route on /api/v1/fees/precise -> preciseFeesFixture with an invented spread
 *         page route on POST /api/tx -> 400 (broadcast-failure test)
 *         Xverse's vendor backends -> installXverseOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: mint round-trip through Xverse with nLockTime=21; a cat-flagged coin whose cat the fee takes asks
 *         for a box and is spent once it is ticked; fee tiers drive the manual input; manual fee overrides land
 *         on-chain; sign cancel and broadcast failure surface as errors
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  waitForUtxoAt,
  waitForUtxoMatching,
  waitForElectrsSync,
  rpc,
  mineBlocks,
  waitForTxConfirmed,
  waitForApprovalPopup,
  approvalGate,
  clickApprovalAndRequireClose,
  waitForStyleClickable,
  installContextErrorGuard,
  installXverseOfflineRoutes,
  launchWalletContext,
  unlockXverse,
  approveXverseConnect,
  approveXverseSignPopup,
  regtestServiceUrls,
  regtestWallet,
} from 'ordpool-sdk/e2e';

import { MOCKED_CAT, routeMockedCatInscription } from './lib/mocked-cat-inscription';
import { openCoinList } from './lib/open-coin-list';
import { confirmAssetToMiner } from './lib/confirm-fee-box';
import { CAPTURED_CLEAN_OUTPUT_BODY } from './lib/captured-clean-output';
import { preciseFeesFixture } from 'ordpool-sdk/testing';

// Clean `/output` body (indexed, carries nothing): the SDK's captured ord and
// cat21-ord answers for one clean regtest coin (lib/captured-clean-output; the
// scan refuses an answer from another network). The fail-closed classifier reads an absent
// `sat_ranges` as NOT-INDEXED, so a hand-written body without it would class
// the funding coin unknown and disable the mint button.
const CLEAN_OUTPUT_BODY = CAPTURED_CLEAN_OUTPUT_BODY;

// The same merge for a coin carrying a CAT-21 cat (cat21-ord reports the cat,
// the full ord reports nothing), so the scanner classifies it as an asset coin.
// One body serves both reads; the full ord's inscriptions and runes win over
// cat21-ord's `runes: null`, which a full ord's answer would read as not indexed.
const CAT_OUTPUT_BODY = { ...MOCKED_CAT.ord, ...MOCKED_CAT.cat21Ord, inscriptions: MOCKED_CAT.ord.inscriptions, runes: MOCKED_CAT.ord.runes };

/**
 * E2E (regtest mint) — cat21.space /dashboard/mint
 *
 * Pixel-themed sibling of ordpool's /cat21-mint regtest spec. Drives
 * the cat21.space Angular page through a complete CAT-21 round-trip
 * on a local Bitcoin Regtest stack with the real Xverse extension.
 *
 * The flow mirrors ordpool's spec step-for-step; the differences are
 * just selectors (cat21.space ships its own data-testid surface) and
 * the connect button (cat21.space uses the `<app-wallet-connect>`
 * picker modal directly instead of mempool framework's connect link).
 *
 * Pre-conditions the workflow guarantees:
 *   - bitcoind regtest is up with ≥101 mined blocks (coinbase maturity)
 *   - ordpool-electrs is up on E2E_ELECTRS_HOST_PORT
 *   - the SDK's fees-electrs-stub is up on E2E_FEES_STUB_PORT: a static
 *     /api/v1/fees/precise, a static ord /output body, and a
 *     path-for-path /api/* proxy to electrs
 *   - cat21-indexer/frontend is served at FRONTEND_URL with the regtest
 *     cat21Config: mempoolApiUrl and both ord URLs -> the fees stub,
 *     cat21ApiUrl -> E2E_APP_BACKEND_PORT, the cat21-indexer backend the lane boots
 *   - the Xverse `.crx` is unpacked at XVERSE_EXT_PATH
 *   - a seeded user-data-dir is at XVERSE_SEED_USER_DATA_DIR (the
 *     SDK's globalSetup produced it during the workflow's earlier
 *     "seed Xverse" step)
 *
 * Needs the Xverse binary and its seeded user-data-dir, staged by the
 * workflow.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const MINT_PATH = '/dashboard/mint';

const FUND_AMOUNT_BTC = 0.001;
const FUND_AMOUNT_SATS = Math.round(FUND_AMOUNT_BTC * 1e8);

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.XVERSE_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/xverse');
const SEED_USER_DATA_DIR =
  process.env.XVERSE_SEED_USER_DATA_DIR
  ?? path.resolve(__dirname, '../../test-results/xverse-seed-user-data-dir');

const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
let extensionId: string;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;
// Hoisted state shared across `test()` blocks. The persistent context
// remembers the connected wallet in localStorage, so test 2 can spin
// up a fresh page and auto-reconnect to the same payment address.
let sharedPaymentAddress: string | undefined;

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({
    path: path.resolve(RESULTS_DIR, `cat21-mint-regtest-${name}.png`),
    fullPage: true,
  });
}

/**
 * Navigate to /dashboard/mint by clicking through the header nav (rule 4
 * of E2E_BEST_PRACTICES.md). Assumes the wallet is already connected;
 * test 1 does the first-time connect via a direct goto to /dashboard/mint
 * (its `mint-cta` element IS the connect entry — the "single entry" the
 * rule permits per test). Every subsequent test uses this helper.
 */
async function navigateViaHeaderToMint(page: Page): Promise<void> {
  await page.goto(FRONTEND_URL, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('wallet-connected-btn').waitFor({ state: 'visible' });
  await page.getByTestId('nav-dashboard').click();
  await page.waitForURL('**/dashboard');
  await page.getByTestId('dashboard-card-mint').click();
  await page.waitForURL('**/dashboard/mint');
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(EXT_PATH, 'manifest.json'))) {
    throw new Error(
      `Xverse extension not unpacked at ${EXT_PATH}. The workflow should ` +
      'have run the SDK\'s playwright-bootstrap.sh xverse step first.',
    );
  }
  if (!fs.existsSync(path.join(SEED_USER_DATA_DIR, 'Default'))) {
    throw new Error(
      `Xverse seed user-data-dir missing at ${SEED_USER_DATA_DIR}. The SDK's ` +
      'globalSetup should have produced it before this spec ran.',
    );
  }

  const tip = Number(rpc('getblockcount').trim());
  if (tip < 101) {
    throw new Error(
      `regtest tip is ${tip} (<101). regtest-bootstrap.sh should have mined ` +
      'past coinbase maturity before this spec ran.',
    );
  }

  const workingDir = `${SEED_USER_DATA_DIR}.cat21mint-${process.pid}-${Date.now()}`;
  fs.cpSync(SEED_USER_DATA_DIR, workingDir, { recursive: true });
  for (const stale of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    fs.rmSync(path.join(workingDir, stale), { force: true });
  }

  context = await launchWalletContext({
    wallet: 'xverse',
    extensionPath: EXT_PATH,
    userDataDir: workingDir,
  });
  await installXverseOfflineRoutes(context);
  // Fails a test on any uncaught exception, console.error or failed request on
  // a page of ours. A test that provokes one declares it with expectBrowserError.
  browserErrorGuard = installContextErrorGuard(context);

  // Default every BROWSER-side ord `/output/<outpoint>` scan to a clean body.
  // The SDK's safe-auto funding recommendation force-scans the funding UTXO
  // regardless of size, and the fees stub answers /output with a static
  // `cats:[0]` (correct only for the bid flow's real cat outpoint), which would
  // falsely flag a plain funding coin as carrying cat #0 and hide
  // `mint-found-funds`. The asset-scanner test overrides this per page with its
  // own page.route for a specific cat outpoint (page routes win over context
  // routes). The node-side cat-verification fetch is not a page request, so it
  // still reaches the stub's `cats:[0]` directly.
  await context.route('**/output/*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify(CLEAN_OUTPUT_BODY),
    });
  });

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

test('cat21 mint round-trip on regtest via cat21.space /dashboard/mint + Xverse', async () => {
  // ─── 1. Unlock the vault ──────────────────────────────────────
  const primer = await unlockXverse(context, extensionId);
  await shot(primer, '01-unlocked');
  await primer.close();

  // ─── 2. Open /dashboard/mint, click Connect, approve in Xverse ─
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  await shot(page, '02-page-loaded');

  // Before a wallet is connected the mint form's button slot holds "Connect a
  // wallet" (data-testid="mint-cta"); it and the header's "Connect" open the
  // same ngb-modal picker.
  const cta = page.getByTestId('mint-cta');
  await expect(cta).toBeVisible();

  // Clicking Xverse in the modal triggers sats-connect, which opens the
  // Xverse connect popup. approveXverseConnect snapshots the open pages
  // before the clicks, finds the popup among the new ones and approves it.
  await approveXverseConnect(context, async () => {
    // The wallet-connect trigger inside the CTA (an icon + "Connect"). Pinned by
    // its data-testid rather than text so the visible label can change freely.
    await page.getByTestId('wallet-connect-btn').first().click();

    // The modal lists supported wallets — click Xverse. Pick by testid
    // (matrix-driven rows carry `wallet-pick-<type>`), immune to label wording.
    await page.getByTestId('wallet-pick-xverse').first()
      .click();
    await shot(page, '03-picker-clicked');
  });

  // ─── 3. Read the payment address from the empty-state ─────────
  // Before funding, the wallet has no viable UTXOs. cat21.space
  // renders the empty-state with data-testid="mint-no-utxos" and a
  // `<code>{{ connectedWallet()!.paymentAddress }}</code>` we can
  // pluck the bcrt1q address from verbatim.
  const noUtxos = page.getByTestId('mint-no-utxos');
  await expect(noUtxos).toBeVisible();
  const paymentCode = noUtxos.locator('code').first();
  await expect(paymentCode).toHaveText(/^bcrt1q/);
  const paymentAddress = (await paymentCode.textContent())!.trim();
  console.log(`[cat21-mint-page] payment=${paymentAddress}`);
  const wallet = { paymentAddress };
  sharedPaymentAddress = paymentAddress;

  // ─── 4. Fund the payment address, mine, wait for electrs ──────
  const fundTxid = rpc(`-rpcwallet=${regtestWallet()}`, 'sendtoaddress', wallet.paymentAddress, String(FUND_AMOUNT_BTC)).trim();
  console.log(`[cat21-mint-page] funded ${wallet.paymentAddress} with ${FUND_AMOUNT_BTC} BTC tx=${fundTxid}`);
  const fundedTip = mineBlocks(1);
  await waitForElectrsSync(fundedTip);

  // Poll the address→utxo index until the funding UTXO is visible.
  // waitForElectrsSync confirms the block and its transactions; electrs
  // indexes the address→utxo mapping after that, so an immediate getUtxos
  // can miss the fresh output.
  await waitForUtxoAt(wallet.paymentAddress, FUND_AMOUNT_SATS);

  // ─── 4b. Reload page to refresh UTXO state ─────────────────────
  // The orchestrator fires getUtxos once on connect; funding after
  // doesn't trigger a re-fetch. A page reload forces a fresh
  // utxos$ pipeline. The SDK persists the last-connected wallet in
  // localStorage and restores it on init without asking the wallet.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await shot(page, '04b-reloaded');

  // ─── 5. Wait for the "found funds" banner + Mint button ────────
  // After the orchestrator picks up the new UTXO from electrs, the
  // empty-state vanishes and the summary panel + happy-path banner
  // (data-testid="mint-found-funds") render. The mint button gates
  // on `canMint()`; once funded + auto-picked, it enables.
  const foundFunds = page.getByTestId('mint-found-funds');
  await expect(foundFunds).toBeVisible();
  await shot(page, '05-found-funds');

  const mintBtn = page.getByTestId('mint-btn');
  await expect(mintBtn).toBeEnabled();

  // ─── 5b. Sub-floor input is silently ignored ──────────────────
  // The picker's `onManualInputChange` short-circuits values below
  // `minFeeRate()` (0.1 sat/vB) — it doesn't propagate them to the
  // orchestrator. So typing 0 or 0.05 leaves the orchestrator's
  // last good rate in place, and the Mint button stays ENABLED
  // (the user doesn't get punished for a typo). We pin that
  // behaviour and verify the summary's Miner fee doesn't drop to
  // ~0 (which is what would happen if a sub-floor value leaked
  // through and the simulation ran at rate=0).
  // The breakdown sits under the cost line's "Details".
  await page.locator('[data-testid="mint-summary-section"] .cost-summary').click();
  const minerFeeVal2 = page.locator(
    '[data-testid="mint-summary-section"] .cost-row',
  ).filter({ hasText: /Network fee/ }).getByTestId('cost-ledger-sat');
  await expect(minerFeeVal2).toBeVisible();
  const baseFeeStr = (await minerFeeVal2.textContent())!.trim();
  const baseFee = Number(baseFeeStr.replace(/[^\d]/g, ''));
  expect(baseFee).toBeGreaterThan(0);

  // A rate below the min relay fee: the SDK's message shows, the fee stays at
  // the last usable rate, and Mint waits (as on ordpool.space).
  const manualFeeInput = page.getByTestId('fees-picker-manual-input');
  const feeError = page.getByTestId('fees-picker-error');
  await manualFeeInput.fill('0');
  await manualFeeInput.press('Tab');
  await expect(feeError).toHaveText('Enter at least 0.1 sat/vB; lower rates do not relay.');
  await expect(mintBtn).toBeDisabled();
  expect(
    Number((await minerFeeVal2.textContent())!.replace(/[^\d]/g, '')),
  ).toBe(baseFee);

  await manualFeeInput.fill('0.05');
  await manualFeeInput.press('Tab');
  await expect(feeError).toHaveText('Enter at least 0.1 sat/vB; lower rates do not relay.');
  await expect(mintBtn).toBeDisabled();
  expect(
    Number((await minerFeeVal2.textContent())!.replace(/[^\d]/g, '')),
  ).toBe(baseFee);

  // Reset to a clean known value for the rest of the round-trip.
  await manualFeeInput.fill('1');
  await manualFeeInput.press('Tab');
  await expect(feeError).toHaveCount(0);
  await expect(mintBtn).toBeEnabled();

  // ─── 6. Click Mint, approve sign popup ─────────────────────────
  const knownPagesBeforeSign = new Set(context.pages());
  await mintBtn.click();

  await approveXverseSignPopup({
    context,
    knownPages: knownPagesBeforeSign,
    onScreenshot: (p) => shot(p, '06-sign-approval'),
  });

  // ─── 7. Wait for success card + extract broadcast txid ────────
  const successCard = page.getByTestId('mint-success');
  await expect(successCard).toBeVisible();
  // Rule §6: complement the positive success card with a DOM-state
  // proof that the mint button dropped out of the `minting`/`ready`
  // phase. On cat21.space the template gates mint-btn on `@if
  // (state() !== 'success')`, so the button UNMOUNTS on success —
  // count === 0 is the semantic equivalent of `aria-busy='false'`
  // for a template that removes the element entirely.
  await expect(page.getByTestId('mint-btn')).toHaveCount(0);
  await shot(page, '07-success');

  const successLink = successCard.locator('a').first();
  const successHref = await successLink.getAttribute('href');
  expect(successHref).toBeTruthy();
  const txidMatch = successHref!.match(/\/tx\/([0-9a-f]{64})/);
  expect(txidMatch).not.toBeNull();
  const broadcastTxid = txidMatch![1];
  console.log(`[cat21-mint-page] success txid = ${broadcastTxid}`);

  // ─── 8. Mine the confirmation block, verify on-chain ──────────
  // The cat21-indexer frontend doesn't bundle ordpool-parser (the
  // production gallery reads SVGs from the indexer backend instead),
  // so we stop at locktime=21 + confirmed block. The deeper parser
  // assertions live in the ordpool sister spec.
  mineBlocks(1);
  const esploraTx = await waitForTxConfirmed(broadcastTxid);
  console.log(`[cat21-mint-page] locktime=${esploraTx.locktime}  block_hash=${esploraTx.status.block_hash}`);
  expect(esploraTx.locktime).toBe(21);
  // RBF prevention — CAT-21 inputs MUST have sequence ≥ 0xfffffffe.
  // RBF-replaceable mints can be "accelerated" by a wallet (the
  // Xverse 2024 incident) which drops `nLockTime=21` and kills the
  // cat. See `project_cat21_must_not_signal_rbf.md` for the history.
  expect(esploraTx.vin.length).toBeGreaterThan(0);
  for (const vin of esploraTx.vin) {
    expect(vin.sequence).toBeGreaterThanOrEqual(0xfffffffe);
  }
  // Output integrity — output 0 holds the cat sat at exactly 546
  // sat. Wallets that quietly reshuffle outputs (or drop dust)
  // would misplace the cat sat even though locktime + parseability
  // still hold, because ord assigns the cat number to the first
  // sat of the first output.
  expect(esploraTx.vout.length).toBeGreaterThanOrEqual(1);
  expect(esploraTx.vout[0].value).toBe(546);
});

/**
 * Regression for the UtxoContentScanner -> UI warning pipeline.
 *
 * Mirrors the ordpool spec. The cat21-mint dashboard surfaces an
 * `asset found` badge on the row of any funding-source UTXO whose
 * `/output/<outpoint>` response carries inscriptions, runes, or cats.
 * On regtest there's no real ord upstream that knows about our
 * outpoints, so we intercept `/output/<outpoint>` at the Playwright
 * route layer and return cat metadata for one specific outpoint
 * (a small UTXO we fund just before opening the page).
 *
 * What this proves on the cat21.space side:
 *   1. The orchestrator queries `/output/<outpoint>` on both ord
 *      URLs for funding-source UTXOs ≤ 50_000 sat.
 *   2. When the response carries assets, the row's bucket flips to
 *      `assets` (observable on its `[data-bucket]` attribute) with the
 *      `⚠ asset found` bucket badge.
 *   3. The action button on that row reads "Use anyway" with the
 *      `.utxo-pick-override` styling — a deliberate friction
 *      step so the user can't single-click into a cat-burning mint.
 */
test('asset scanner: cat-bearing funding UTXO surfaces the "asset found" warning', async () => {
  if (!sharedPaymentAddress) {
    throw new Error('first test must have set sharedPaymentAddress');
  }
  const paymentAddress = sharedPaymentAddress;

  const SMALL_FUND_BTC = 0.00015;
  const SMALL_FUND_SATS = Math.round(SMALL_FUND_BTC * 1e8);
  const fundTxid = rpc(`-rpcwallet=${regtestWallet()}`, 'sendtoaddress', paymentAddress, String(SMALL_FUND_BTC)).trim();
  console.log(`[asset-scanner] cat-mock target txid=${fundTxid} (small UTXO ${SMALL_FUND_SATS} sat)`);
  const tip = mineBlocks(1);
  await waitForElectrsSync(tip);
  // electrs's address index can lag behind the chain tip by ~hundreds
  // of ms after a block is mined: `waitForElectrsSync` waits for the
  // block and its transactions, not until per-address UTXO queries see
  // the new outputs. waitForUtxoMatching polls with a deadline
  // so the test tolerates the lag.
  const small = await waitForUtxoMatching(
    paymentAddress,
    (u) => u.value === SMALL_FUND_SATS && u.txid === fundTxid,
    `the ${SMALL_FUND_SATS}-sat funding coin from ${fundTxid}`,
  );
  const catOutpoint = `${small.txid}:${small.vout}`;
  console.log(`[asset-scanner] cat-bearing outpoint = ${catOutpoint}`);

  const page = await context.newPage();
  // Anti-cheating pattern (2026-07-21 orderbook post-mortem): the
  // frontend is expected to build ord `/output/<txid>:<vout>` URLs.
  // If it builds anything malformed (missing colon, NaN vout, wrong
  // txid length), the loose `url.includes(catOutpoint)` fallback
  // would silently return "no cat" and the test would pass while
  // production ships a broken URL. Regex-parse strictly; push any
  // URL that doesn't match the shape into `badOutputCalls` and
  // assert the list is empty at the end of the test.
  // The cat's number lookup for the mocked cat (see routeMockedCatInscription).
  await routeMockedCatInscription(page, small);
  const badOutputCalls: string[] = [];
  await page.route('**/output/*', async (route) => {
    const url = route.request().url();
    const m = url.match(/\/output\/([0-9a-f]{64}):(\d+)(?:\?|#|$)/i);
    if (!m) {
      badOutputCalls.push(url);
    }
    const requestedOutpoint = m ? `${m[1].toLowerCase()}:${m[2]}` : '';
    const isCatTarget = requestedOutpoint === catOutpoint.toLowerCase();
    const body = isCatTarget ? CAT_OUTPUT_BODY : CLEAN_OUTPUT_BODY;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify(body),
    });
  });

  await navigateViaHeaderToMint(page);
  await shot(page, 'as-01-page-loaded');

  // Open the coin list: it is already open when pickerOpenByDefault() holds,
  // otherwise "Change" in the cost line opens it.
  await openCoinList(page, 'mint-expert');
  await shot(page, 'as-02-picker-open');

  // Find the cat-mocked row by IDENTITY (its outpoint test-id), then assert its
  // bucket flipped to `assets` — the two acts the old bucket-keyed test-id did
  // at once, kept separate so the async scan transition has its own retry and the
  // bucket proof is explicit rather than a side effect of the selector resolving.
  const assetRow = page.getByTestId(`utxo-row-${small.txid}-${small.vout}`);
  await expect(assetRow).toBeVisible();
  await expect(assetRow).toHaveAttribute('data-bucket', 'assets');
  await shot(page, 'as-03-asset-row-visible');

  // The card names what the coin carries: the mocked cat.
  const assetLine = assetRow.locator('.coin-assets');
  await expect(assetLine).toBeVisible();
  await expect(assetLine).toContainText('Cat #');

  // The card's radio is the override variant, not picked yet.
  const overrideBtn = assetRow.locator('.utxo-pick-override');
  await expect(overrideBtn).toBeVisible();
  await expect(overrideBtn).not.toBeChecked();

  // Clicking it selects the row. The mocked cat sits on the coin's last sat,
  // which the fee takes: the SDK asks for a box naming the cat before the
  // mint, and the button stays off until it is ticked.
  await overrideBtn.click();
  await confirmAssetToMiner(page, `Cat #${MOCKED_CAT.catInscription.number}`);
  await shot(page, 'as-04-box-after-select');

  // ─── Box ticked → full mint round-trip — the cat is burned ──
  // The user owns their funds and has confirmed what goes to the miner.
  // Completing the mint here proves:
  //   1. The override click actually selected the coin the box names.
  //   2. The Mint button comes on once the box is ticked.
  //   3. The PSBT broadcast uses the cat-bearing outpoint as input
  //      (verified by the on-chain `vin` lookup) — i.e. "I know
  //      what I'm doing, mint anyway" actually reaches the chain
  //      and the previous cat sat is symbolically burned.
  const burnMintBtn = page.getByTestId('mint-btn');
  await expect(burnMintBtn).toBeEnabled();
  const knownBeforeBurnSign = new Set(context.pages());
  await burnMintBtn.click();
  await approveXverseSignPopup({
    context,
    knownPages: knownBeforeBurnSign,
  });

  const burnSuccessCard = page.getByTestId('mint-success');
  await expect(burnSuccessCard).toBeVisible();
  const burnHref = await burnSuccessCard.locator('a').first().getAttribute('href');
  const burnTxidMatch = burnHref!.match(/\/tx\/([0-9a-f]{64})/);
  expect(burnTxidMatch).not.toBeNull();
  const burnTxid = burnTxidMatch![1];
  mineBlocks(1);
  const burnTx = await waitForTxConfirmed(burnTxid);
  expect(burnTx.locktime).toBe(21);
  expect(burnTx.vout[0].value).toBe(546);
  for (const vin of burnTx.vin) {
    expect(vin.sequence).toBeGreaterThanOrEqual(0xfffffffe);
  }
  const spentCatOutpoint = burnTx.vin.some(
    (v: { txid: string; vout: number }) => `${v.txid}:${v.vout}` === catOutpoint,
  );
  expect(spentCatOutpoint).toBe(true);

  // No malformed /output/ URLs made it to the mock during the whole
  // scenario. See the anti-cheating comment on the route setup.
  expect(
    badOutputCalls,
    `frontend built malformed /output/ URLs: ${JSON.stringify(badOutputCalls)}`,
  ).toHaveLength(0);
});

/**
 * Regression for the fee-rate picker.
 *
 * cat21.space's `<app-fees-picker>` renders the recommended rates as four
 * segments (No priority / Low / Medium / High) bound to a polled
 * recommendedFees$ stream that hits `/api/v1/fees/precise` on the
 * stub (`{fastestFee:5, halfHourFee:3, hourFee:1, economyFee:1,
 * minimumFee:1}`). Clicking a tier calls `pickTier()` which writes
 * the tier's rate into the mint orchestrator's fee-rate signal and
 * mirrors it back into the fee field.
 *
 * The test pins:
 *   1. Buttons populate (lose their disabled state) once the REST poll
 *      returns. Each button shows its tier label + the integer rate.
 *   2. Clicking High writes "5" into the fee field and gives that segment
 *      `.fee-segment-active`.
 *   3. Clicking Low writes "1" and migrates the active class.
 *   4. The manual-input itself round-trips: typing "7" updates which
 *      tier is "active" (none, since 7 isn't a tier rate) — this is
 *      the user-overrides-tier path.
 */
test('fee picker: tier clicks update the manual input + active state', async () => {
  const page = await context.newPage();
  await navigateViaHeaderToMint(page);
  await shot(page, 'fp-01-loaded');

  // Wait for the picker to come out of its disabled-while-loading state.
  const buttons = page.locator('[data-testid^="fees-picker-tier-"]');
  await expect(buttons).toHaveCount(4);
  await expect(buttons.first()).toBeEnabled();
  await shot(page, 'fp-02-picker-ready');

  // The segments by tier: High = fastest (5), Medium = half hour (3), Low = hour (1), No priority = economy (1).
  const high = page.getByTestId('fees-picker-tier-fastest');
  const medium = page.getByTestId('fees-picker-tier-halfHour');
  const low = page.getByTestId('fees-picker-tier-hour');
  await expect(high).toContainText('High');
  await expect(high).toContainText('5');
  await expect(medium).toContainText('Medium');
  await expect(medium).toContainText('3');
  await expect(low).toContainText('Low');
  await expect(page.getByTestId('fees-picker-tier-economy')).toContainText('No priority');

  const manualInput = page.getByTestId('fees-picker-manual-input');

  // Click High → field "5" + active class on High.
  await high.click();
  await expect(manualInput).toHaveValue('5');
  await expect(high).toHaveClass(/fee-segment-active/);
  await shot(page, 'fp-03-fastest-clicked');

  // Click Medium → field "3" + active class moves.
  await medium.click();
  await expect(manualInput).toHaveValue('3');
  await expect(medium).toHaveClass(/fee-segment-active/);
  await expect(high).not.toHaveClass(/fee-segment-active/);

  // Click Low → field "1" + active class moves.
  await low.click();
  await expect(manualInput).toHaveValue('1');
  await expect(low).toHaveClass(/fee-segment-active/);

  // ─── Manual-input propagates to the orchestrator simulation ───
  // Maintainer-reported regression: "typing in the fee box" had no
  // visible effect on cat21.space. The picker's tier-active state
  // moving is necessary but not sufficient — the rate signal also
  // has to feed the downstream simulation that the summary section
  // displays. We pin that by reading the `Miner fee` value at
  // rate=1, then typing 7 and asserting it goes up.
  // The breakdown sits under the cost line's "Details".
  await page.locator('[data-testid="mint-summary-section"] .cost-summary').click();
  const minerFeeVal = page.locator(
    '[data-testid="mint-summary-section"] .cost-row',
  ).filter({ hasText: /Network fee/ }).getByTestId('cost-ledger-sat');
  await expect(minerFeeVal).toBeVisible();
  const feeAt1Text = (await minerFeeVal.textContent())!.trim();
  const feeAt1 = Number(feeAt1Text.replace(/[^\d]/g, ''));
  expect(Number.isFinite(feeAt1)).toBe(true);
  expect(feeAt1).toBeGreaterThan(0);

  // Type a custom rate. 7 deliberately doesn't match any tier so it
  // also pins the tier-active fall-back behaviour.
  await manualInput.fill('7');
  await manualInput.press('Tab');
  for (let i = 0; i < 4; i++) {
    await expect(buttons.nth(i)).not.toHaveClass(/fee-segment-active/);
  }

  // Wait for `simulations$` to re-emit at the new rate. Higher rate
  // means proportionally larger miner fee. We don't pin the exact
  // ratio (the simulation also reserves dust + considers the
  // change-fold rule) — just that it moves in the right direction
  // and by a non-trivial margin (≥ 3× covers regression noise).
  await expect.poll(async () => {
    const t = (await minerFeeVal.textContent())!.trim();
    return Number(t.replace(/[^\d]/g, ''));
  }, { message: 'miner fee never updated after typing rate=7' })
    .toBeGreaterThan(feeAt1 * 3);

  const feeAt7Text = (await minerFeeVal.textContent())!.trim();
  const feeAt7 = Number(feeAt7Text.replace(/[^\d]/g, ''));
  console.log(`[manual-input] miner fee at 1 sat/vB = ${feeAt1}; at 7 sat/vB = ${feeAt7} (×${(feeAt7 / feeAt1).toFixed(2)})`);
  await shot(page, 'fp-04-manual-override');

  // Round-trip back to 1 to prove the propagation isn't one-way.
  await manualInput.fill('1');
  await manualInput.press('Tab');
  await expect.poll(async () => {
    const t = (await minerFeeVal.textContent())!.trim();
    return Number(t.replace(/[^\d]/g, ''));
  }).toBeLessThan(feeAt7);
});

/**
 * Manual-override end-to-end: the user's typed rate must be EXACTLY
 * the rate that lands on-chain, regardless of what the picker is
 * suggesting at the moment.
 *
 * Two real scenarios:
 *
 *   A. "Mempool is hot, picker suggests high, user still wants low."
 *      Page.route mocks `/api/v1/fees/precise` with fastest=100
 *      so the picker tiles fill with high numbers. User types `1`.
 *      Resulting on-chain tx must have fee_rate ≈ 1 sat/vB.
 *
 *   B. "Mempool is quiet, picker suggests low, user wants a purple
 *      cat." (CAT-21 colour buckets are fee-rate driven — high fees
 *      = rare colours: fire at 69 sat/vB, saturated at 420.) Default
 *      stub fees stand. User types `100`. Resulting on-chain tx
 *      must have fee_rate ≈ 100 sat/vB.
 *
 * Both scenarios verify the rate downstream of every reactivity step:
 * `(ngModelChange)` → orchestrator rate signal → simulations() →
 * PSBT construction → Xverse signing → broadcast → confirmed block.
 * Tolerance is ±1 sat/vB to absorb the orchestrator's
 * `ceil(rate × vsize)` rounding plus dust-fold accounting on the
 * change output.
 */

async function mintAtRateAndVerify(opts: {
  rate: number;
  scenarioLabel: string;
  /** When set, intercept the fees REST poll and return fastest=100,
   *  halfHour=60, hour=30, economy=20, min=10 so the picker tiles
   *  visibly disagree with the user's typed rate. */
  mockFeesAsHigh?: boolean;
}): Promise<{ broadcastTxid: string; fee: number; vsize: number; rate: number }> {
  if (!sharedPaymentAddress) throw new Error('first test must have set sharedPaymentAddress');

  const page = await context.newPage();
  if (opts.mockFeesAsHigh) {
    await page.route('**/api/v1/fees/precise', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
        body: JSON.stringify(preciseFeesFixture({
          fastestFee: 100,
          halfHourFee: 60,
          hourFee: 30,
          economyFee: 20,
          minimumFee: 10,
        })),
      });
    });
  }

  // ─── Fund a fresh UTXO ───────────────────────────────────────
  const FUND_BTC = 0.001;
  const fundTxid = rpc(`-rpcwallet=${regtestWallet()}`, 'sendtoaddress', sharedPaymentAddress, String(FUND_BTC)).trim();
  console.log(`[${opts.scenarioLabel}] funded ${sharedPaymentAddress} +${FUND_BTC} BTC tx=${fundTxid}`);
  const tip = mineBlocks(1);
  await waitForElectrsSync(tip);

  // ─── Open page, auto-reconnect ───────────────────────────────
  await navigateViaHeaderToMint(page);
  await shot(page, `mr-${opts.scenarioLabel}-01-loaded`);

  // ─── Wait for picker, sanity-pin that the tiles reflect the
  // expected scenario context (verifies the mock landed, where
  // applicable). ──────────────────────────────────────────────
  const tiles = page.locator('[data-testid^="fees-picker-tier-"]');
  await expect(tiles).toHaveCount(4);
  await expect(tiles.first()).toBeEnabled();
  if (opts.mockFeesAsHigh) {
    await expect(page.getByTestId('fees-picker-tier-fastest')).toContainText('100');
  }

  // ─── Override with the user's typed rate ─────────────────────
  const manualInput = page.getByTestId('fees-picker-manual-input');
  await manualInput.fill(String(opts.rate));
  await manualInput.press('Tab');
  await shot(page, `mr-${opts.scenarioLabel}-02-rate-typed`);

  // ─── Wait for found-funds + Mint button ──────────────────────
  const foundFunds = page.getByTestId('mint-found-funds');
  await expect(foundFunds).toBeVisible();
  const mintBtn = page.getByTestId('mint-btn');
  await expect(mintBtn).toBeEnabled();
  await shot(page, `mr-${opts.scenarioLabel}-03-ready`);

  // ─── Click Mint, approve sign popup ──────────────────────────
  const knownBeforeSign = new Set(context.pages());
  await mintBtn.click();
  await approveXverseSignPopup({
    context,
    knownPages: knownBeforeSign,
    onScreenshot: (p) => shot(p, `mr-${opts.scenarioLabel}-04-sign-popup`),
  });

  // ─── Wait for success card + broadcast txid ──────────────────
  const successCard = page.getByTestId('mint-success');
  await expect(successCard).toBeVisible();
  await shot(page, `mr-${opts.scenarioLabel}-05-success`);
  const successHref = await successCard.locator('a').first().getAttribute('href');
  const txidMatch = successHref!.match(/\/tx\/([0-9a-f]{64})/);
  expect(txidMatch).not.toBeNull();
  const broadcastTxid = txidMatch![1];

  // ─── Mine confirmation block, read on-chain tx ───────────────
  mineBlocks(1);
  const tx = await waitForTxConfirmed(broadcastTxid);
  expect(tx.locktime).toBe(21);
  // RBF + output integrity on every mint round-trip — see test 1
  // for the safety rationale.
  expect(tx.vin.length).toBeGreaterThan(0);
  for (const vin of tx.vin) {
    expect(vin.sequence).toBeGreaterThanOrEqual(0xfffffffe);
  }
  expect(tx.vout.length).toBeGreaterThanOrEqual(1);
  expect(tx.vout[0].value).toBe(546);
  // electrs's GET /tx/<txid> returns {fee, size, weight, ...}.
  // Vsize is ceil(weight/4) per BIP141; rate = fee / vsize sat/vB.
  const vsize = Math.ceil(tx.weight / 4);
  const rate = tx.fee / vsize;
  console.log(`[${opts.scenarioLabel}] fee=${tx.fee} sat, vsize=${vsize} vB, rate=${rate.toFixed(3)} sat/vB (target ${opts.rate})`);

  await page.close();
  return { broadcastTxid, fee: tx.fee, vsize, rate };
}

test('manual override: typing 100 mints a "purple cat" — high rate ends up on-chain', async () => {
  const { rate } = await mintAtRateAndVerify({ rate: 100, scenarioLabel: 'purple' });
  // ±1 sat/vB tolerance — the orchestrator pads the change-fold
  // boundary by up to 1 vB worth of fee. Anything more would be a
  // real divergence between the user's typed value and the mined
  // tx.
  expect(Math.abs(rate - 100)).toBeLessThan(1);
});

test('manual override: typing 1 while the picker suggests 100 (mempool hot) — low rate ends up on-chain', async () => {
  const { rate } = await mintAtRateAndVerify({ rate: 1, scenarioLabel: 'hot-mempool', mockFeesAsHigh: true });
  expect(Math.abs(rate - 1)).toBeLessThan(1);
});

/**
 * Sign-popup cancel — the user changes their mind partway through.
 * The orchestrator's mint() must reject cleanly, the success card
 * must NOT render, and no on-chain tx must be broadcast.
 */
test('sign-popup cancel keeps state coherent', async () => {
  if (!sharedPaymentAddress) throw new Error('first test must have set sharedPaymentAddress');

  const FUND_BTC = 0.0003;
  rpc(`-rpcwallet=${regtestWallet()}`, 'sendtoaddress', sharedPaymentAddress, String(FUND_BTC));
  await waitForElectrsSync(mineBlocks(1));

  const page = await context.newPage();
  await navigateViaHeaderToMint(page);

  const mintBtn = page.getByTestId('mint-btn');
  const manualInput = page.getByTestId('fees-picker-manual-input');
  await manualInput.fill('1');
  await manualInput.press('Tab');
  await expect(mintBtn).toBeEnabled();
  await shot(page, 'cancel-01-ready');

  const knownBeforeCancel = new Set(context.pages());
  await mintBtn.click();
  const cancelPopup = await waitForApprovalPopup({
    context,
    knownPages: knownBeforeCancel,
    isApproval: approvalGate({ url: /^chrome-extension:\/\//, control: (p) => p.getByText(/review transaction/i).first() }),
  });
  await shot(cancelPopup, 'cancel-02-popup');
  browserErrorGuard.expectBrowserError(
    /\[Connect\] Error during sign transaction request cancel/,
    'the spec clicks Cancel in the Xverse sign popup and sats-connect logs the rejected request',
  );
  const cancelButton = cancelPopup.getByRole('button', { name: /^cancel$/i }).first();
  await waitForStyleClickable(cancelButton, { label: 'Xverse cancel' });
  await clickApprovalAndRequireClose(cancelButton, cancelPopup, { label: 'Xverse sign popup (cancel)' });

  // The rejected sign settles the mint as an error, which is the state that
  // says no success is coming.
  await expect(page.getByTestId('mint-error')).toBeVisible();
  await shot(page, 'cancel-03-after-close');
  await expect(page.getByTestId('mint-success')).toHaveCount(0);
});

/**
 * Broadcast-failure error path — Xverse signs the PSBT fine, but
 * POST `/api/tx` is mocked to return 400 (e.g. mempool rejection
 * for non-standard tx, fee-too-low post-replacement, or a
 * stale-UTXO double-spend). The orchestrator's broadcast call must
 * surface as a `[data-testid="mint-error"]` alert, NOT as a fake
 * `mint-success`. "Inputs missing or spent" can also mean that this very
 * mint is already out, so the SDK asks the node for it before it reports
 * the failure; the node does not know it and answers 404.
 */
test('broadcast failure surfaces as an error, not a fake success', async () => {
  if (!sharedPaymentAddress) throw new Error('first test must have set sharedPaymentAddress');

  const FUND_BTC = 0.0003;
  rpc(`-rpcwallet=${regtestWallet()}`, 'sendtoaddress', sharedPaymentAddress, String(FUND_BTC));
  await waitForElectrsSync(mineBlocks(1));

  const page = await context.newPage();
  browserErrorGuard.expectBrowserError(
    /Failed to load resource: the server responded with a status of 400/,
    'the spec fulfils POST /api/tx with 400 to prove the broadcast error path',
  );
  browserErrorGuard.expectBrowserError(
    /Failed to load resource: the server responded with a status of 404/,
    'after the refusal the SDK asks the node for the signed mint, which was never sent',
  );
  const notFound: string[] = [];
  page.on('response', (r) => { if (r.status() === 404) notFound.push(`${r.request().method()} ${new URL(r.url()).pathname}`); });
  await page.route('**/api/tx', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({
        status: 400,
        contentType: 'text/plain',
        headers: { 'access-control-allow-origin': '*' },
        body: 'test-induced broadcast rejection: bad-txns-inputs-missingorspent',
      });
      return;
    }
    await route.continue();
  });
  await navigateViaHeaderToMint(page);

  const mintBtn = page.getByTestId('mint-btn');
  const manualInput = page.getByTestId('fees-picker-manual-input');
  await manualInput.fill('1');
  await manualInput.press('Tab');
  await expect(mintBtn).toBeEnabled();

  const knownBeforeBcast = new Set(context.pages());
  await mintBtn.click();
  await approveXverseSignPopup({
    context,
    knownPages: knownBeforeBcast,
  });

  const errorAlert = page.getByTestId('mint-error');
  await expect(errorAlert).toBeVisible();
  await shot(page, 'bcast-fail-01-error-alert');
  await expect(page.getByTestId('mint-success')).toHaveCount(0);
  // The guard sees a 404 without its URL, so the one that is expected is named here.
  expect(notFound).toEqual([expect.stringMatching(/^GET \/api\/tx\/[0-9a-f]{64}$/)]);
});
