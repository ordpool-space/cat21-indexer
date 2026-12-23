/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord), cat21-wallet (.crx)
 * Faked:
 *         /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 * Proves: the page-built bid for a 546-sat and a 9000-sat cat pays the typed seller address,
 *         keeps the cat size, never asks the buyer to sign input 0 and settles on-chain; a sign-in declined in the
 *         wallet is told, and the next click posts the bid; the buyer
 *         funding guard leaves an inscription, cat, rune or rare-sat coin unspent
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  onboardCat21Wallet,
  DirtyCoinAsset,
  fundCommonSats,
  mineBlocks,
  waitForTxConfirmed,
  rpc,
  installContextErrorGuard,
  approveCat21WalletConnectPopup,
  approveCat21WalletSignPopup,
  launchWalletContext,
  installLeatherOfflineRoutes,
  installCat21WalletOrdRoutes,
  installCat21WalletApiRoutes,
  closeCat21WalletPage,
  regtestServiceUrls,
  regtestWallet,
} from 'ordpool-sdk/e2e';
import { declineSignIn, SIGN_IN_DECLINED } from './lib/decline-sign-in';
import { seedDirtyCoin, seedListedCat } from './lib/seed-coins';
import { LONG_AGO, serveRate } from './lib/serve-rate';


/**
 * E2E (regtest) — cat21.space place-bid, driven THROUGH THE PAGE, zero mock.
 *
 * The bid PSBT is the one money-path artifact cat21.space produces that
 * no spec proved the PAGE builds. The existing bid round-trip (in
 * `cat21wallet-mint-regtest.e2e.spec.ts`) drives the ACCEPT page but builds the
 * PSBT itself via `buildCat21BidPsbt` — so it proves the accept page
 * counter-signs a valid PSBT, never that the place-bid page constructs one.
 * This spec closes that: the BUYER (cat21-wallet) fills the place-bid form
 * and the PAGE builds + buyer-signs the PSBT; a neutral bitcoin-cli SELLER
 * signs input 0 and broadcasts.
 *
 * THE LOAD-BEARING ASSERTION is that the seller is paid at P — the payment
 * address the TEST TYPED into `place-bid-seller-payment-input` — and NEVER at
 * O, the cat's on-chain owner (ordinals) address. That distinction is the
 * 2026-07-18 regression: place-bid once took `resolvedSellerAddress` from an
 * ord lookup (which returns the ordinals address O) and piped it in as the
 * payment address, so every URL-driven accept broke silently on Xverse /
 * Leather / OKX. `seedListedCat` mints the cat to an owner O that is DISTINCT
 * from the P the buyer types, so a page that regressed to paying O fails here.
 * P is the independent oracle (a literal the test controls), per
 * E2E_BEST_PRACTICES 0.0 — never a value the app computed.
 *
 * ZERO MOCK: the place-bid cat lookup chains the cat21-indexer backend
 * (/api/cat/:N -> txHash), cat21-ord (satpoint + owner), and electrs
 * (scriptPubKey cross-check). All three run for real in the workflow — a
 * hand-typed /api/cat/:N stub is the exact shape of the getCatsAtOutput
 * production bug (number[] vs inscription-id strings), so it is banned here.
 *
 * MUTATION CHECK (throwaway branch, not CI): point the place-bid builder's
 * seller-payment at O instead of P (or have the page ignore the typed field).
 * The vout[1] address assertion goes RED while the cat-moved and price
 * assertions stay green. Proof the seller-payment line is load-bearing.
 *
 * Needs: real cat21-wallet binary + full regtest stack + synced NestJS
 * backend.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;
const MINT_PATH = '/dashboard/mint';
const PLACE_BID_PATH = '/dashboard/trade/make';

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
let extensionId: string;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

// NOT serial: the regtest config is workers:1 + fullyParallel:false, so tests
// already run sequentially in one worker sharing the beforeAll'd context. Serial
// mode would additionally SKIP remaining tests on the first failure, which under
// the dirty-coin mutation (a broken guard) would hide three of the four reds —
// each cell must be able to show its own assertion fail.

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({
    path: path.resolve(RESULTS_DIR, `place-bid-${name}.png`),
    fullPage: true,
  });
}

/**
 * Money-path assertion on the buyer's sign popup: a bid is sniping-proof
 * precisely because the BUYER signs only their own funding inputs and NEVER the
 * seller's cat UTXO. ord's `wallet offer create` (which the SDK mirrors)
 * pre-selects that seller UTXO as input 0 and leaves it UNSIGNED; the buyer's
 * funding inputs follow at index >= 1. cat21-wallet drives which inputs it signs
 * through `signAtIndex=<n>` params on the sign-psbt popup URL.
 *
 * Self-guarding against a vacuous check: assert the URL IS a sign-psbt route
 * carrying at least one `signAtIndex` (so a URL that never encoded indices reds
 * here, not silently), THEN assert none of those indices is 0. The `=0`
 * substring only matches index 0 exactly — integer indices are `=`-delimited, so
 * `signAtIndex=10` does not contain `signAtIndex=0`. If the builder ever asked
 * the buyer to sign the seller's input, the second assertion goes red.
 *
 * Takes the popup page `approveCat21WalletSignPopup` returns. The popup has
 * closed by then; a closed Playwright page keeps the URL it last showed.
 */
function assertBuyerNeverSignsSellerInput0(signPopup: Page): void {
  const url = signPopup.url();
  expect(url, 'buyer sign popup must be the sign-psbt route').toContain('sign-psbt');
  expect(url, 'buyer sign popup must carry at least one signAtIndex (else the check is vacuous)')
    .toMatch(/signAtIndex=\d+/);
  expect(url, 'buyer must NOT be asked to sign the seller cat input 0 (sniping-proof invariant)')
    .not.toContain('signAtIndex=0');
}

/**
 * Connect cat21-wallet via the mint page and read BOTH addresses from the
 * header popover: the payment address (buyer funding, bcrt1q) and the
 * ordinals address (where the bought cat lands, bcrt1p). Both are the real
 * wallet-returned values, read independently of anything the place-bid page
 * computes.
 */
async function connectAndReadAddresses(
  page: Page,
): Promise<{ paymentAddress: string; ordinalsAddress: string }> {
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  const connectedBtn = page.getByTestId('wallet-connected-btn');
  const cta = page.getByTestId('mint-cta');
  // Idempotent: a later cell (new page, same context) may already be connected
  // — wait for EITHER the connected header or the connect CTA, then only run
  // the connect flow when not yet connected.
  await expect(connectedBtn.or(cta)).toBeVisible();

  if (!(await connectedBtn.isVisible())) {
    const knownPagesBeforeConnect = new Set(context.pages());
    await page.getByTestId('wallet-connect-btn').first().click();
    const picker = page.getByTestId('wallet-pick-cat21wallet').first();
    await expect(picker).toBeVisible();
    await picker.click();

    await approveCat21WalletConnectPopup(context, knownPagesBeforeConnect);
    await expect(connectedBtn).toBeVisible();
  }

  await connectedBtn.click();
  const payEl = page.getByTestId('wallet-payment-address-full');
  await expect(payEl).toHaveText(/^bcrt1q/);
  const paymentAddress = (await payEl.textContent())!.trim();
  const ordEl = page.getByTestId('wallet-ordinals-address-full');
  await expect(ordEl).toHaveText(/^bcrt1p/);
  const ordinalsAddress = (await ordEl.textContent())!.trim();
  // Close the popover so it doesn't overlay later interactions.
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

  // NO `/output` mock — the whole point is that the place-bid cat lookup +
  // the buyer-funding asset scan hit the REAL ords the workflow wires in.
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
 * One place-bid cell at a given cat size: the full page flow end to end +
 * an on-chain settle by a neutral bitcoin-cli seller. The load-bearing
 * assertion is vout[1].scriptPubKey.address === P (the typed payment address),
 * with the amount checked separately so a right-amount/wrong-destination
 * regression is caught (see the O!=P mutation).
 *
 * With a rate that is too old every amount stands in sats alone, and the bid
 * is built and settled all the same.
 */
async function runPlaceBidCell(valueSats: number, priceSats: number, rate: 'current' | 'too old' = 'current'): Promise<void> {
  const tag = `place-bid:${valueSats}`;

  // ─── 1. Connect the BUYER (cat21-wallet), read its real addresses ─
  const page = await context.newPage();
  const { paymentAddress: buyerPayment, ordinalsAddress: buyerOrdinals } =
    await connectAndReadAddresses(page);
  console.log(`[${tag}] buyer payment=${buyerPayment} ordinals=${buyerOrdinals}`);

  // ─── 2. Fund the buyer with a clean coin under the auto-scan floor ─
  // 0.00045 BTC = 45 000 sat: covers price + fee, below AUTO_SCAN_MAX_VALUE_SAT
  // (50k) so the funding picker auto-scans + auto-picks it clean.
  await fundCommonSats(buyerPayment, 0.00045);

  // ─── 3. Seed a REAL listed cat owned by O, distinct from P ──────
  // O = the cat's ordinals owner (a fresh bitcoin-cli address the SELLER
  // controls, so bitcoin-cli can sign input 0). P = the seller's PAYMENT
  // address, a DIFFERENT bitcoin-cli address — the literal the buyer types.
  const O = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const P = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  expect(P).not.toBe(O);
  const listed = await seedListedCat({ ordinalsAddress: O, valueSats });
  expect(listed.sellerOrdinalsAddress).toBe(O);
  expect(listed.value).toBe(valueSats);
  console.log(`[${tag}] listed cat #${listed.catNumber} at ${listed.txid}:${listed.vout} value=${listed.value} owner O=${O} payTo P=${P}`);

  // ─── 4. Wait for the NestJS backend to sync the new cat ─────────
  await waitForBackendCat(listed.catNumber);

  // ─── 5. Drive the place-bid PAGE: lookup N, type P, type price ─
  await serveRate(rate === 'too old' ? { time: LONG_AGO } : {});
  const rateAnswered = page.waitForResponse((res) => res.url().endsWith('/api/v1/prices'));
  await page.goto(`${FRONTEND_URL}${PLACE_BID_PATH}`, { waitUntil: 'domcontentloaded' });

  const catInput = page.getByTestId('place-bid-cat-number-input');
  await expect(catInput).toBeVisible();
  await catInput.fill(String(listed.catNumber));
  await page.getByTestId('place-bid-lookup-cta').click();
  // Lookup resolves the target via backend -> ord -> electrs (all real).
  await expect(page.getByTestId('place-bid-resolved')).toBeVisible();

  await page.getByTestId('place-bid-seller-payment-input').fill(P);
  await page.getByTestId('place-bid-price-input').fill(String(priceSats));
  await shot(page, `${valueSats}-01-form-filled`);

  // The page distinguishes P (typed payment) from O (owner) in the UI too:
  // because P !== O, the override warning MUST surface. This is not the
  // proof (the on-chain assertion is), but it pins that the page treats the
  // owner as owner and the typed field as the payment target.
  await expect(page.getByTestId('place-bid-address-override-warning')).toBeVisible();

  // Summary + CTA enable once the buyer-funding simulation resolves.
  await expect(page.getByTestId('place-bid-summary-section')).toBeVisible();
  const buildBtn = page.getByTestId('place-bid-cta');
  await expect(buildBtn).toBeEnabled();
  await rateAnswered;
  const dollars = rate === 'too old' ? '' : '\\s+\\(\\$\\d+\\.\\d{2}\\)';
  await expect(page.getByTestId('cost-total')).toHaveText(new RegExp(`^\\s*\\d[\\d\\s]*\\ssats${dollars}\\s*$`));
  await expect(page.getByTestId('place-bid-seller-receives')).toHaveText(new RegExp(`The seller receives\\s+\\d[\\d\\s]*\\ssats${dollars}:`));
  await expect(page.getByTestId('typed-sats-usd')).toHaveCount(rate === 'too old' ? 0 : 1);

  // ─── 6. Build the bid → cat21-wallet buyer-signs in a popup ───
  const knownBeforeSign = new Set(context.pages());
  await buildBtn.click();
  const signPopup = await approveCat21WalletSignPopup({
    context,
    knownPages: knownBeforeSign,
    screenshot: async (p) => { await shot(p, `${valueSats}-02-sign-popup`); },
  });
  assertBuyerNeverSignsSellerInput0(signPopup);

  // ─── 7. Read the PAGE-BUILT, buyer-signed PSBT ──────────────────
  await expect(page.getByTestId('place-bid-success')).toBeVisible();
  // The raw base64 lives in a collapsed <details>; the primary output is the
  // always-visible accept-link. Expand it
  // (the real user action) before reading the textarea.
  await page.getByTestId('place-bid-raw-bid-summary').click();
  const artifact = page.getByTestId('place-bid-artifact-textarea');
  await expect(artifact).toBeVisible();
  const pageBuiltPsbt = (await artifact.inputValue()).trim();
  expect(pageBuiltPsbt.length).toBeGreaterThan(0);
  await shot(page, `${valueSats}-03-bid-built`);
  console.log(`[${tag}] page-built PSBT length=${pageBuiltPsbt.length}`);

  // ─── 7b. Post it: declined in the wallet first, then signed ─────
  // Only the first bid of the file: from then on the sign-in is saved.
  if (valueSats === 546) {
    const post = page.getByTestId('place-bid-post-orderbook-cta');
    await declineSignIn({ context, press: () => post.click(), address: buyerOrdinals });
    await expect(page.getByTestId('place-bid-post-orderbook-error')).toContainText(SIGN_IN_DECLINED);
    await shot(page, '03b-sign-in-declined');
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, '03b-sign-in-declined-390');
    if (desktop) await page.setViewportSize(desktop);
    const knownBeforePost = new Set(context.pages());
    await post.click();
    await approveCat21WalletSignPopup({ context, knownPages: knownBeforePost });
    await expect(page.getByTestId('place-bid-post-orderbook-success')).toContainText('is on the orderbook');
  }

  // ─── 8. Seller (bitcoin-cli, owns O) signs input 0 + broadcasts ─
  // finalize=true completes the PSBT: the buyer's funding inputs are already
  // signed by the page/wallet, and bitcoin-cli holds O's key for input 0.
  const processed = JSON.parse(
    rpc(`-rpcwallet=${regtestWallet()}`, '-named', 'walletprocesspsbt',
      `psbt=${pageBuiltPsbt}`, 'sign=true', 'finalize=true'),
  ) as { psbt: string; hex?: string; complete: boolean };
  expect(processed.complete).toBe(true);
  const settleHex = processed.hex
    ?? (JSON.parse(rpc('finalizepsbt', processed.psbt)) as { hex: string }).hex;
  const settleTxid = rpc('sendrawtransaction', settleHex).trim();
  console.log(`[${tag}] settlement txid=${settleTxid}`);

  // ─── 9. Confirm + on-chain verification ─────────────────────────
  mineBlocks(1);
  await waitForTxConfirmed(settleTxid);
  const settleRaw = JSON.parse(
    rpc(`-rpcwallet=${regtestWallet()}`, 'getrawtransaction', settleTxid, '2'),
  ) as { vout: Array<{ value: number; scriptPubKey: { address?: string } }> };

  // Output 0 = the cat, size PRESERVED, at the BUYER's ordinals address.
  expect(Math.round(settleRaw.vout[0].value * 1e8)).toBe(valueSats);
  expect(settleRaw.vout[0].scriptPubKey.address).toBe(buyerOrdinals);

  // ─── 10. THE PROOF: seller paid at P (typed), the amount price+value ─
  expect(Math.round(settleRaw.vout[1].value * 1e8)).toBe(priceSats + valueSats);
  expect(settleRaw.vout[1].scriptPubKey.address).toBe(P);
  // And O (the owner address) is paid by NOTHING — the regression guard.
  const paidToO = settleRaw.vout.filter((v) => v.scriptPubKey.address === O);
  expect(paidToO).toHaveLength(0);
  console.log(`[${tag}] cat -> buyer ${buyerOrdinals}; seller paid ${priceSats + valueSats} @ P=${P}; O=${O} paid nothing`);

  await page.close();
}

test('place-bid @ 546 (fresh-postage cat): page pays typed P, never owner O', async () => {
  await runPlaceBidCell(546, 10_000);
});

// 546 and a hardcoded 546 coincide, so a 546-only test proves nothing about
// size handling. The 9000 cell proves the PAGE preserves the real cat UTXO size
// end to end (bid output 0 = the incoming cat value, byte for byte) — the
// property the 2026-08-29 546-hardcode in the bid builder broke, and the one
// thing the SDK's builder-level byte-parity proof cannot reach.
test('place-bid @ 9000 (non-postage cat): page preserves the size + pays typed P', async () => {
  await runPlaceBidCell(9_000, 12_000);
});

test('place-bid with a rate from weeks ago: sats without dollars, and the bid is built and settled', async () => {
  try {
    await runPlaceBidCell(3_000, 12_000, 'too old');
  } finally {
    await serveRate();
  }
});

/**
 * Dirty-coin protection on the place-bid BUYER-funding side, END TO END in
 * cat21.space's own wiring. Seeds a coin carrying a real <asset> at the buyer's
 * payment address, sized so an UNGUARDED best-fit selection would pick it:
 * dirty 20k < clean 40k, both cover the ~10k requirement, both under the 50k
 * auto-scan floor (so both get scanned rather than left 'unscanned'). The
 * guard (the SDK's class-AGNOSTIC recommendFunding, which avoids whatever the
 * scan flags as has-assets) must steer funding to the clean coin, leaving the
 * dirty coin's outpoint UNSPENT after settle.
 *
 * The green direction alone is NOT evidence. The mutation is ONE class-agnostic
 * lever (throwaway branch): neutralise recommendFunding's clean filter in the
 * installed SDK so every covering coin is selectable; the picker then takes the
 * smaller dirty coin and it gets spent, turning ALL of these cells RED, each
 * naming its own asset. Immune to the incidental rare sat every seedInscribedCoin
 * coin carries, because classification is not consulted under that mutation.
 */
async function runPlaceBidDirtyCell(asset: DirtyCoinAsset): Promise<void> {
  const tag = `place-bid:dirty:${asset}`;
  const PRICE_SATS = 10_000;
  const CAT_VALUE = 546;
  const DIRTY_SATS = 20_000; // covers price+fee, < clean, < 50k auto-scan floor
  const CLEAN_SATS = 40_000; // covers comfortably, > dirty, < 50k

  // ─── 1. Connect the buyer (cat21-wallet), read its addresses ────
  const page = await context.newPage();
  const { paymentAddress: buyerPayment } = await connectAndReadAddresses(page);

  // ─── 2. Buyer funding: a CLEAN coin the guard should steer TO, and a
  //        DIRTY coin an unguarded best-fit would pick FIRST (it is smaller). ─
  await fundCommonSats(buyerPayment, CLEAN_SATS / 1e8);
  const dirty = await seedDirtyCoin({ asset, address: buyerPayment, valueSats: DIRTY_SATS });
  console.log(`[${tag}] dirty ${asset} coin ${dirty.outpoint} value=${dirty.value} assetId=${dirty.assetId}`);

  // ─── 3. A target cat to bid on (owner O, distinct payment P) ──
  const O = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const P = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  const listed = await seedListedCat({ ordinalsAddress: O, valueSats: CAT_VALUE });
  await waitForBackendCat(listed.catNumber);

  // ─── 4. Drive place-bid to a built, buyer-signed bid ─────────
  await page.goto(`${FRONTEND_URL}${PLACE_BID_PATH}`, { waitUntil: 'domcontentloaded' });

  const catInput = page.getByTestId('place-bid-cat-number-input');
  await expect(catInput).toBeVisible();
  await catInput.fill(String(listed.catNumber));
  await page.getByTestId('place-bid-lookup-cta').click();
  await expect(page.getByTestId('place-bid-resolved')).toBeVisible();
  await page.getByTestId('place-bid-seller-payment-input').fill(P);
  await page.getByTestId('place-bid-price-input').fill(String(PRICE_SATS));

  // The guard steered funding to the clean coin, so the simulation resolves and
  // the CTA enables. (Under the mutation the dirty coin is picked instead, but
  // the build still succeeds — the proof is on-chain, below.)
  await expect(page.getByTestId('place-bid-summary-section')).toBeVisible();
  const buildBtn = page.getByTestId('place-bid-cta');
  await expect(buildBtn).toBeEnabled();

  const knownBeforeSign = new Set(context.pages());
  await buildBtn.click();
  const signPopup = await approveCat21WalletSignPopup({ context, knownPages: knownBeforeSign });
  assertBuyerNeverSignsSellerInput0(signPopup);

  // ─── 5. Read the page-built PSBT, seller settles on-chain ───────
  await expect(page.getByTestId('place-bid-success')).toBeVisible();
  await page.getByTestId('place-bid-raw-bid-summary').click();
  const pageBuiltPsbt = (await page.getByTestId('place-bid-artifact-textarea').inputValue()).trim();
  const processed = JSON.parse(
    rpc(`-rpcwallet=${regtestWallet()}`, '-named', 'walletprocesspsbt',
      `psbt=${pageBuiltPsbt}`, 'sign=true', 'finalize=true'),
  ) as { psbt: string; hex?: string; complete: boolean };
  const settleHex = processed.hex
    ?? (JSON.parse(rpc('finalizepsbt', processed.psbt)) as { hex: string }).hex;
  const settleTxid = rpc('sendrawtransaction', settleHex).trim();
  mineBlocks(1);
  await waitForTxConfirmed(settleTxid);

  // ─── 6. THE PROOF: the dirty coin was NOT spent ─────────────────
  // gettxout returns the txout for an unspent outpoint, empty for a spent one.
  // Under a working guard the bid funded from the clean coin, so the dirty
  // coin survives; under the recommendFunding mutation it is spent and this
  // goes RED naming this asset.
  const txout = rpc('gettxout', dirty.txid, String(dirty.vout)).trim();
  expect(txout.length, `dirty ${asset} coin ${dirty.outpoint} was SPENT — the funding guard did not steer away from it`).toBeGreaterThan(0);
  const settleRaw = JSON.parse(
    rpc(`-rpcwallet=${regtestWallet()}`, 'getrawtransaction', settleTxid, '2'),
  ) as { vin: Array<{ txid: string; vout: number }> };
  const spentDirty = settleRaw.vin.some((v) => v.txid === dirty.txid && v.vout === dirty.vout);
  expect(spentDirty, `settle tx spent the dirty ${asset} coin ${dirty.outpoint}`).toBe(false);
  console.log(`[${tag}] SURVIVED — guard steered funding to the clean coin`);

  await page.close();
}

test('place-bid dirty-coin guard: an INSCRIPTION funding coin is not spent', async () => {
  await runPlaceBidDirtyCell('inscription');
});

test('place-bid dirty-coin guard: a CAT funding coin is not spent', async () => {
  await runPlaceBidDirtyCell('cat');
});

test('place-bid dirty-coin guard: a RUNE funding coin is not spent', async () => {
  await runPlaceBidDirtyCell('rune');
});

test('place-bid dirty-coin guard: a RARE-SAT funding coin is not spent', async () => {
  await runPlaceBidDirtyCell('rareSat');
});
