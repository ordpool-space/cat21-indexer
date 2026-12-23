/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord), cat21-wallet (.crx)
 * Faked:
 *         /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 * Proves: for a rune dirty-only pool, the mint page renders mint-asset-notice naming the seeded rune
 *         with the mint CTA enabled; for an inscription or a rare sat on the coin's first sat, the SDK's one
 *         info line names it (and the rare sat the coin opens on, read from the index), no checkbox, no
 *         notice, the CTA enabled; for a cat on the coin's first sat, the SDK never picks the coin, and a
 *         deliberate pick shows the SDK's refusal with no checkbox and a disabled CTA; a rare sat away from
 *         the first sat (seedRareSatCoin rareAt, stock ord at the exact satpoint) on the change output is
 *         named by the notice, and one the fee takes is avoided, and a deliberate pick shows the SDK's
 *         sentence, one unticked box with its statement, and a disabled CTA
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Locator, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  onboardCat21Wallet,
  getStockOrdOutput,
  DirtyCoinAsset,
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
import { measuredTextContrast } from './lib/measured-text-contrast';
import { openCoinList } from './lib/open-coin-list';
import { CAT21_POSTAGE_SATS, keepNumbersOnOneLine } from 'ordpool-sdk/core';
import { landingRareInSentence, rareInSentenceAt } from './lib/landing-rare-sat';
import { shortId } from './lib/short-id';
import { expectSingleLine } from './lib/single-line';
import { seedDirtyCoin, seedRareSatCoin } from './lib/seed-coins';

/**
 * E2E (regtest) — cat21.space MINT asset-notice path, END TO END in cat21.space's
 * own wiring, for all four asset classes. The other side of the dirty-coin coin:
 * the dirty-coin matrix proves the guard STEERS AWAY when a clean coin exists;
 * this proves that when NO clean coin covers and the wallet keeps a SEPARATE
 * payment address (cat21-wallet does), the SDK NOTICEs and PROCEEDS rather than
 * blocking (the maintainer's "never spend an asset to the miners by accident"
 * ruling, separate-address branch).
 *
 * Each cell seeds ONLY a dirty coin carrying a real <asset> at the payment
 * address (no clean coin), sized to cover a small mint and below the 50k
 * auto-scan floor so it classifies without a manual scan. What sits on the
 * coin's first sat stays the wallet's own under the new cat, so the inscription
 * and rare-sat cells see an info line, not a notice. For a rune the page must:
 *   - render `mint-asset-notice`, naming the SPECIFIC asset by the id the
 *     fixture seeded (positive-equality on `dirty.assetId`, NEVER an id read back
 *     out of the recommendation and compared to itself), and
 *   - leave the mint CTA ENABLED — proceed is allowed on a separate-address
 *     wallet. The proceed-vs-block decision is the SDK's (resolveFundingPick
 *     returns the coin for asset-notice, null for a one-address wallet's
 *     expert-required), which is why one template cannot drift from another.
 *
 * SCENARIO-B ASSERTION DISCIPLINE: this NEVER asserts the dirty coin survives.
 * On the separate-address path the coin is spent ON PURPOSE — asserting survival
 * would assert the feature does not work. It also does not EXECUTE the mint per
 * cell: a real mint's clean change coin would leave the next cell no longer
 * dirty-only (it would take the 'auto' branch). The target here is the render
 * (notice visible + asset NAMED + CTA ENABLED); the spend-on-proceed is
 * corroborated once, in isolation, by the mint-dirtycoin lane.
 *
 * MUTATION CHECK (throwaway branch, not CI): force the wallet's topology to
 * one-address (neutralise isOneAddressWallet / resolveFundingTopology so it reads
 * every wallet as one-address). The status becomes expert-required, the notice
 * never renders and the CTA is disabled, so the notice-visible + CTA-enabled
 * assertions go RED in the rune cell. That red is the proof the notice path is
 * load-bearing on the topology derivation, not decoration.
 *
 * Needs: real cat21-wallet binary + full regtest stack.
 */

const FRONTEND_URL = regtestServiceUrls().app;

/**
 * The number regtest cat21-ord gives the cat `catId` (`GET /inscription/<id>`,
 * the route the page's scanner reads it from). Fails loudly when cat21-ord
 * does not know the cat, because then the seed did not produce one.
 */
async function seededCatNumber(catId: string): Promise<number> {
  const res = await fetch(`${regtestServiceUrls().ord}/inscription/${catId}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`cat21-ord has no cat ${catId}: HTTP ${res.status}`);
  const body = (await res.json()) as { number?: unknown };
  if (typeof body.number !== 'number') throw new Error(`cat21-ord answered ${catId} without a number`);
  return body.number;
}
const MINT_PATH = '/dashboard/mint';

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

let context: BrowserContext;
let extensionId: string;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({
    path: path.resolve(RESULTS_DIR, `mint-assetnotice-${name}.png`),
    fullPage: true,
  });
}

/** Connect cat21-wallet via the mint page; return the payment address. */
async function connectAndReadPayment(page: Page): Promise<string> {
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
  await page.getByTestId('wallet-connected-btn').click();
  return paymentAddress;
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
  // wired in (stock ord for inscriptions/runes/rare sats, cat21-ord for cats).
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
 * One asset-notice cell. Load-bearing: the notice renders and names the SEEDED
 * asset id, and the CTA stays enabled. The dirty coin is sized as the ONLY cover
 * — decreasing across cells so a prior cell's ~clean change never becomes a
 * smaller competing cover (the shared-wallet trap the transfer cells hit).
 */
/**
 * A cat on the funding coin's first sat: the new cat would go onto the sat of
 * a cat, which the SDK refuses outright (no checkbox can lift it). The SDK's
 * own pick never lands on that coin while another covers, and a deliberate
 * pick shows the SDK's sentence, no box, and a disabled CTA. The coin card
 * still names the cat.
 */
async function catOnLandingSatIsNotUsed(page: Page, dirty: { outpoint: string; txid: string; vout: number; assetId: string }): Promise<void> {
  const catName = `Cat #${await seededCatNumber(dirty.assetId)}`;
  await openCoinList(page, 'mint-expert');
  const catRow = page.getByTestId(`utxo-row-${dirty.txid}-${dirty.vout}`);
  await expect(catRow).toHaveAttribute('data-bucket', 'assets');
  await expect(catRow.getByTestId('utxo-content-line').first()).toContainText(catName);
  // The SDK's own pick: another coin (a prior cell's), never the cat coin.
  const debug = page.getByTestId('mint-debug-funding');
  await expect(debug).toHaveAttribute('data-recommended-outpoint', /^[0-9a-f]{64}:\d+$/);
  await expect(debug, 'the SDK must not pick the coin whose first sat carries a cat').not.toHaveAttribute('data-recommended-outpoint', dirty.outpoint);
  await shot(page, 'cat-not-picked');

  // A deliberate pick: refused with the SDK's sentence, no box, CTA disabled.
  await catRow.locator('input[type="radio"]').click();
  await expect(page.getByTestId('mint-consent-reason')).toHaveText(
    `The coin paying for this mint carries ${catName} on the sat the new cat goes onto, so it is not used.`,
  );
  await expect(page.getByTestId('mint-consent-box')).toHaveCount(0);
  await expect(page.getByTestId('mint-btn')).toBeDisabled();
  await shot(page, 'cat-picked-refused');
}

async function runAssetNoticeCell(asset: DirtyCoinAsset, dirtySats: number): Promise<void> {
  const tag = `mint:asset-notice:${asset}`;
  const RATE = 5; // sat/vB; a small mint so the dirty coin comfortably covers it

  const page = await context.newPage();
  const payment = await connectAndReadPayment(page);
  console.log(`[${tag}] payment=${payment} dirtySats=${dirtySats}`);

  // Seed ONLY a dirty coin — no clean coin. It is the sole cover, so the SDK
  // must select it; on a separate-address wallet that yields asset-notice.
  const dirty = await seedDirtyCoin({ asset, address: payment, valueSats: dirtySats });
  console.log(`[${tag}] dirty ${asset} coin ${dirty.outpoint} value=${dirty.value} assetId=${dirty.assetId}`);

  // Reload mint so the orchestrator RE-FETCHES the wallet's UTXOs. It fetches on
  // wallet-connect (before this cell seeded its coin), not on fee change, so
  // without a reload the freshly-seeded coin is never a candidate and the
  // recommendation stays on a prior cell's coin. This is what makes the naming
  // assertion deterministic.
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });

  const manualInput = page.getByTestId('fees-picker-manual-input');
  await expect(manualInput).toBeVisible();
  await manualInput.fill(String(RATE));
  await manualInput.press('Tab');

  if (asset === 'cat') {
    await catOnLandingSatIsNotUsed(page, dirty);
    await page.close();
    return;
  }

  // Wait until the recommendation reflects THIS cell's freshly-seeded coin,
  // not a prior cell's already-scanned one. The four cells share one wallet, so
  // a larger earlier coin is the recommendation until the new (smaller) coin's
  // scan settles; the decreasing per-cell sizes then make this cell's coin the
  // best fit. Waiting on the recommended OUTPOINT is what makes the naming
  // assertion below deterministic: the seed's assetId is only on its own coin.
  await expect(
    page.getByTestId('mint-debug-funding'),
    `the recommendation never settled on THIS cell's seeded ${asset} coin ${dirty.outpoint}`,
  ).toHaveAttribute('data-recommended-outpoint', dirty.outpoint);

  // ─── THE LOAD-BEARING ASSERTIONS ─────────────────────────────────
  // The rare sat the coin opens on, if any, as the index reports it: it is on
  // the sat the new cat goes onto, so the SDK names it in the info line.
  const landingRare = await landingRareInSentence(dirty.outpoint);
  console.log(`[${tag}] landing rare sat: ${landingRare ?? 'none'}`);
  // textContent, not toHaveText: the SDK's no-break spaces ("block 9") are
  // part of the line, and toHaveText collapses them.
  const exactText = (l: Locator) => l.evaluate((el) => (el.textContent ?? '').replace(/[ \t\n\r]+/g, ' ').trim());
  const infoLines = page.getByTestId('mint-landing-info-line');
  if (asset === 'inscription' || asset === 'rareSat') {
    // seedDirtyCoin puts the inscription or the rare sat on the coin's first
    // sat, where the new cat goes; the cat goes to the wallet's own ordinals
    // address, so what sits there stays the wallet's own. The SDK says so in
    // one info line, word for word, with no checkbox, and no notice names it
    // again.
    const expected =
      asset === 'rareSat'
        ? keepNumbersOnOneLine(`The new cat is minted on ${landingRare}. The rare sat is not lost: it stays yours and now carries the new cat.`)
        : landingRare
          ? keepNumbersOnOneLine(`The new cat is minted on the sat of Inscription ${shortId(dirty.assetId)}, which is also ${landingRare}. Neither is lost: both stay yours, and the sat now also carries the new cat.`)
          : keepNumbersOnOneLine(`The new cat is minted on the sat of Inscription ${shortId(dirty.assetId)}. It is not lost: it stays yours and now also carries the new cat.`);
    if (asset === 'rareSat') expect(landingRare, `seedDirtyCoin('rareSat') must put the rare sat on the first sat of ${dirty.outpoint}`).not.toBeNull();
    await expect(infoLines).toHaveCount(1);
    await expect.poll(() => exactText(infoLines.first()), { message: `the ${asset} info line` }).toBe(expected);
    await expect(page.getByTestId('mint-consent-box')).toHaveCount(0);
    await expect(page.getByTestId('mint-asset-notice')).toHaveCount(0);
    await expect(page.getByTestId('mint-btn')).toBeEnabled();
    await shot(page, `${asset}-info`);
    await page.setViewportSize({ width: 390, height: 844 });
    await infoLines.first().scrollIntoViewIfNeeded();
    await shot(page, `${asset}-info-390`);
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  // The notice renders (separate-address wallet, dirty-only pool -> asset-notice).
  const notice = page.getByTestId('mint-asset-notice');
  if (asset === 'rune') {
    await expect(
      notice,
      `asset-notice failed: no mint-asset-notice for the ${asset} case (topology mis-derived, or the pool did not classify dirty)`,
    ).toBeVisible();

    // It NAMES the rune the FIXTURE seeded, with its amount on exactly this
    // coin, in the notice and on the card, the SDK's words (HQ FORM-CONCEPT
    // 60f7a75). The recommended coin IS the seed (asserted above). Premise from
    // ord itself: the seeded coin holds the etching's premine, 100000 base
    // units at divisibility 2 with symbol "@", which ord's Pile shows as
    // "1000 @". The literal below is that reading.
    const entry = (await getStockOrdOutput(dirty.outpoint)).runes?.[dirty.assetId];
    expect(entry, `ord's /output for ${dirty.outpoint} must carry the seeded rune balance`).toEqual({ amount: 100000, divisibility: 2, symbol: '@' });
    const runeLine = `Rune ${dirty.assetId} 1000\u00a0@`;
    expect(await exactText(notice.getByTestId('mint-asset-notice-rune')), 'the notice names the rune with its amount on this coin').toBe(runeLine);
    await openCoinList(page, 'mint-expert');
    const cardLines = page.getByTestId(`utxo-row-${dirty.txid}-${dirty.vout}`).getByTestId('utxo-content-line');
    expect(await cardLines.evaluateAll((els) => els.map((el) => (el.textContent ?? '').replace(/[ \t\n\r]+/g, ' ').trim())), 'the card names the rune with its amount on this coin')
      .toContain(runeLine);
  }

  if (asset === 'rareSat') {
    // The card still names the rare sat, and its title carries the seeded
    // sat's number: the info line above names the same sat.
    await openCoinList(page, 'mint-expert');
    const rareLine = page.getByTestId(`utxo-row-${dirty.txid}-${dirty.vout}`).getByTestId('utxo-content-line').filter({ hasText: 'sat from block' });
    await expect(rareLine.locator('a').first(), `the card's rare sat line must carry the seeded sat ${dirty.assetId} in its title`)
      .toHaveAttribute('title', new RegExp(`sat\\s${dirty.assetId}\\s`));
  }

  // Proceed is allowed: the CTA is ENABLED (this is the separate-address branch).
  const mintBtn = page.getByTestId('mint-btn');
  await expect(
    mintBtn,
    `asset-notice for ${asset}: CTA must stay enabled on a separate-address wallet`,
  ).toBeEnabled();

  // Screenshot with the notice and the enabled CTA both in frame — the maintainer
  // review point: enabled is not permission to bury the notice below the fold.
  if (asset === 'rune') await shot(page, `${asset}-notice`);

  // The summary names the coin the mint spends, shortened, the full outpoint in
  // its title; on a phone the shortened ids stay on one line.
  // "Paid from" sits under the cost line's "Details".
  await page.locator('[data-testid="mint-summary-section"] .cost-summary').click();
  const source = page.getByTestId('cost-paid-from');
  await expect(source).toHaveText(`${shortId(dirty.txid)}:${dirty.vout}`);
  await expect(source).toHaveAttribute('title', dirty.outpoint);
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectSingleLine(source, `${asset}: the summary's source outpoint at 390 px`);
  if (asset === 'rune') {
    await notice.scrollIntoViewIfNeeded();
    await shot(page, `${asset}-notice-390`);
  }
  if (desktop) await page.setViewportSize(desktop);
  console.log(`[${tag}] notice shown naming ${dirty.assetId}, CTA enabled`);

  // CONTRAST, measured on the rendered page, once (the badge/control CSS is
  // class-based and identical across cells). A funding-status label is
  // information, so it must clear WCAG AA (4.5:1) on the orange body; a bare
  // colour there fails ~1.3:1. The override CONTROL is checked first and hardest
  // because it is the single button in the flow that spends an asset-bearing
  // coin. Assert the MEASURED ratio, not "we used a filled badge" — the two are
  // different claims, and only the measured one survives a palette change nobody
  // re-photographs.
  if (asset === 'inscription') {
    // The coin list opens by default for an asset-bucket selection; open it
    // through "Change" when it is not.
    await openCoinList(page, 'mint-expert');
    // The card's amount (the pick's label) and the assets line (the coin's one
    // signal, in the attention colour) on the white card.
    const amountRatio = await measuredTextContrast(page, '[data-bucket="assets"] .coin-amount');
    expect(
      amountRatio,
      `the asset coin's amount contrast is ${amountRatio.toFixed(2)}:1 on the rendered page (WCAG AA needs 4.5)`,
    ).toBeGreaterThanOrEqual(4.5);
    const assetsRatio = await measuredTextContrast(page, '[data-bucket="assets"] .coin-assets li');
    expect(
      assetsRatio,
      `the assets line contrast is ${assetsRatio.toFixed(2)}:1 on the rendered page (WCAG AA needs 4.5)`,
    ).toBeGreaterThanOrEqual(4.5);
    console.log(`[${tag}] contrast: amount=${amountRatio.toFixed(2)}:1 assets=${assetsRatio.toFixed(2)}:1`);
  }

  // We do NOT execute the mint here. This is a MULTI-CELL suite sharing one
  // wallet, and a real mint's CLEAN change coin (the asset moves to the cat
  // output, not the change) would leave the NEXT cell no longer dirty-only, so it
  // would take the 'auto' branch and never reach asset-notice. The coordinator's
  // target for this path is exactly the three assertions above (notice visible +
  // asset NAMED + CTA ENABLED); the CTA being enabled proves proceed is allowed.
  // The actual spend-on-proceed is corroborated once, in isolation, by the
  // mint-dirtycoin lane's mint round-trip — not re-run per cell here.
  await page.close();
}

/**
 * A rare sat AWAY from the landing sat, read by the real stock ord at the
 * exact satpoint (`seedRareSatCoin({ rareAt })`). Where it goes is the
 * build's (first in, first out): on the change output's first sat
 * (`CAT21_POSTAGE_SATS`, right after the new cat's output) it returns home,
 * so the notice names it and nothing asks for a box; on the coin's last sat
 * the fee takes it, so the SDK's own pick avoids the coin while another
 * covers, and a deliberate pick shows the SDK's sentence and one unticked
 * box, the button off.
 */
async function runRareSatAwayCell(place: 'change' | 'fee', valueSats: number): Promise<void> {
  const tag = `mint:rare-sat-away:${place}`;
  const page = await context.newPage();
  const payment = await connectAndReadPayment(page);
  const rareAt = place === 'change' ? CAT21_POSTAGE_SATS : valueSats - 1;
  const seeded = await seedRareSatCoin({ address: payment, valueSats, rareAt });
  const outpoint = `${seeded.txid}:${seeded.vout}`;
  console.log(`[${tag}] coin ${outpoint} value=${seeded.value} sat=${seeded.sat} at offset ${rareAt}`);
  const named = await rareInSentenceAt(outpoint, rareAt);
  expect(named, `premise: the index names the seeded sat ${seeded.sat} at offset ${rareAt} of ${outpoint}`).not.toBeNull();

  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  const manualInput = page.getByTestId('fees-picker-manual-input');
  await expect(manualInput).toBeVisible();
  await manualInput.fill('5');
  await manualInput.press('Tab');
  const debug = page.getByTestId('mint-debug-funding');

  if (place === 'change') {
    await expect(debug, `the recommendation never settled on the seeded coin ${outpoint}`).toHaveAttribute('data-recommended-outpoint', outpoint);
    const notice = page.getByTestId('mint-asset-notice');
    await expect(notice).toBeVisible();
    await expect(notice.locator(`[data-testid="mint-asset-notice-raresat"][href="/sat/${seeded.sat}"]`), `the notice names the rare sat ${seeded.sat}`).toHaveCount(1);
    await expect(page.getByTestId('mint-consent-box')).toHaveCount(0);
    await expect(page.getByTestId('mint-btn')).toBeEnabled();
    await shot(page, 'raresat-away-change');
  } else {
    // The SDK's own pick: another coin (a prior cell's), never this one.
    await expect(debug).toHaveAttribute('data-recommended-outpoint', /^[0-9a-f]{64}:\d+$/);
    await expect(debug, 'the SDK must not pick a coin whose rare sat the fee takes while another covers').not.toHaveAttribute('data-recommended-outpoint', outpoint);
    await openCoinList(page, 'mint-expert');
    await page.getByTestId(`utxo-row-${seeded.txid}-${seeded.vout}`).locator('input[type="radio"]').click();
    const exactText = (l: Locator) => l.evaluate((el) => (el.textContent ?? '').replace(/[ \t\n\r]+/g, ' ').trim());
    await expect.poll(() => exactText(page.getByTestId('mint-consent-reason')), { message: 'the SDK\'s sentence above the box' })
      .toBe(`The coin paying for this mint carries ${named}, which leaves your wallet with this transaction. Confirm it below to use this coin.`);
    await expect(page.getByTestId('mint-consent-box')).toHaveCount(1);
    expect(await exactText(page.getByTestId('mint-consent-statement'))).toBe(keepNumbersOnOneLine(`I know that ${named} goes to the miner as fee and is lost.`));
    await expect(page.getByTestId('mint-consent-box')).not.toBeChecked();
    await expect(page.getByTestId('mint-btn')).toBeDisabled();
    await shot(page, 'raresat-away-fee');
  }
  await page.close();
}

// dirtySats decreases 12k -> 9k -> 6k -> 3k -> 2.5k -> 2k so each cell's coin is
// the sole best fit and no prior ~clean change undercuts it (the shared-wallet
// sizing trap).
test('mint asset-notice: an INSCRIPTION on the first sat of the only coin is told as information, not a notice', async () => {
  await runAssetNoticeCell('inscription', 12_000);
});

test('mint asset-notice: a coin with a cat on its first sat is never picked, and a deliberate pick is refused', async () => {
  await runAssetNoticeCell('cat', 9_000);
});

test('mint asset-notice: a RUNE-only funding pool notices', async () => {
  await runAssetNoticeCell('rune', 6_000);
});

test('mint asset-notice: a RARE SAT on the first sat of the only coin is told as information, not a notice', async () => {
  await runAssetNoticeCell('rareSat', 3_000);
});

test('mint asset-notice: a RARE SAT on the change output returns home, and the notice names it', async () => {
  await runRareSatAwayCell('change', 2_500);
});

test('mint asset-notice: a RARE SAT the fee takes is avoided, and a deliberate pick asks for a box', async () => {
  await runRareSatAwayCell('fee', 2_000);
});
