/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT), Xverse 2.3.2 (.crx, seeded user-data-dir)
 * Faked:  /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 *         Xverse's vendor backends -> installXverseOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: an inscribed funding coin is scanned against the real stock ord and lands in the assets bucket;
 *         on a separate-address wallet whose only coin it is, the inscription sits on the sat the new cat goes
 *         onto and stays the wallet's own: the SDK's info line names it before any click, no checkbox, no
 *         notice line for it, the mint button enabled; after the mint, stock ord places the inscription on the
 *         new cat's output at the wallet's own ordinals address. Before that, a coin with more rare sats than
 *         anyone reads by name is the only one: it is refused although the wallet has a separate payment
 *         address, the warning counts them, and the count opens the full list
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  approveXverseSignPopup,
  mineBlocks,
  installContextErrorGuard,
  installXverseOfflineRoutes,
  rpc,
  launchWalletContext,
  unlockXverse,
  approveXverseConnect,
  regtestServiceUrls,
} from 'ordpool-sdk/e2e';
import { NAMED_ONE_BY_ONE_MAX, keepNumbersOnOneLine } from 'ordpool-sdk/core';
import { listGrounds } from './lib/list-ground';
import { expectFitsPhone } from './lib/fits-phone';
import { landingRareInSentence, rareSatsOnCoin } from './lib/landing-rare-sat';
import { shortId } from './lib/short-id';
import { openCoinList } from './lib/open-coin-list';
import { seedInscribedCoin } from './lib/seed-coins';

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
 *     coin to the connected wallet's PAYMENT address, so it is a genuine funding
 *     candidate the scan is forced to rule on (a 546-sat coin might never be
 *     considered, and the guard would never be asked).
 *   - The first coin holds 2 000 000 sats, among them more than ten rare ones
 *     (this lane counts palindromes): the SDK's `many-assets`. The second one,
 *     30 000 sats, names each asset and is the coin the mint spends.
 *   - The scan reads the REAL local ords the workflow wires in: stock ord
 *     for the `inscriptions` field, cat21-ord for cats. No mock.
 *   - `seedInscribedCoin` puts the inscription on the coin's FIRST sat, the
 *     sat a mint puts the new cat on. The mint pays the new cat to the
 *     wallet's own ordinals address, so the inscription stays the wallet's own
 *     (HQ "Never let a user spend an asset to the miners by accident": warn
 *     only where something may be lost, inform everywhere else). The SDK says
 *     so in an info line (`landingInfo`), with no checkbox, and the funding
 *     notice does not name it again. Xverse keeps a separate payment address,
 *     so the mint proceeds. The one-address block is
 *     `funding-guard-one-address-unisat-regtest.e2e.spec.ts`.
 *
 * THE LOAD-BEARING ASSERTIONS are the inscription id in the info line before
 * the click and its place on the chain after it, NOT the "asset found" badge.
 * The seeded coin ALSO carries a coinbase rare sat (both ords run
 * --index-sats), so the generic badge and a notice for the rare sat fire
 * whether the inscription was found or not. Only the info line and the
 * on-chain place depend on the stock ord's `inscriptions` field.
 *
 * THE MUTATION CHECK (run on a throwaway branch, not in CI): hide the info
 * line on the mint page (its `@if (landingInfo().length > 0)` set to false).
 * The assertion on the line goes RED while the badge stays green on the rare
 * sat.
 *
 * Needs: real Xverse binary + regtest stack.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const MINT_PATH = '/dashboard/mint';

/** Holds 20 of block 1's palindrome sats beside its first sat (sats 5 000 000 000 to 5 001 999 999). */
const CROWDED_COIN_SATS = 2_000_000;

/** Covers the mint, holds a handful of rare sats at most, and is the smaller coin, so best-fit takes it. */
const INSCRIBED_COIN_SATS = 30_000;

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

/** The full address the wallet popover shows under `testid`, once it matches `shape`. */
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

test('funding-safety guard: an inscription on the first sat of the only coin stays yours: an info line names it before any click, no checkbox, and the mint carries it to your ordinals address (real ord, no mock)', async () => {
  // ─── 1. Unlock the Xverse vault ─────────────────────────────────
  const primer = await unlockXverse(context, extensionId);
  await primer.close();

  // ─── 2. Connect Xverse, read both addresses (before funding) ─────
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  const cta = page.getByTestId('mint-cta');
  await expect(cta).toBeVisible();

  await approveXverseConnect(context, async () => {
    await page.getByTestId('wallet-connect-btn').first().click();
    await page.getByTestId('wallet-pick-xverse').first().click();
  });
  await expect(page.getByTestId('mint-no-utxos'), 'premise: the Xverse payment address starts empty; a reused regtest chain holds coins, reset it').toBeVisible();

  const connected = page.getByTestId('wallet-connected-btn');
  await connected.click();
  const paymentAddress = await addressShown(page, 'wallet-payment-address-full', /^bcrt1q/);
  const ordinalsAddress = await addressShown(page, 'wallet-ordinals-address-full', /^bcrt1p/);
  await connected.click();
  expect(ordinalsAddress, 'premise: Xverse keeps a separate payment address').not.toBe(paymentAddress);
  console.log(`[guard] payment=${paymentAddress} ordinals=${ordinalsAddress}`);

  // ─── 3. A coin with more rare sats than anyone reads by name ─────
  // Refused on every wallet, this one with its separate payment address
  // included: the button is off, and the warning says why.
  const crowded = await seedInscribedCoin({ address: paymentAddress, valueSats: CROWDED_COIN_SATS });
  const rareOnCrowded = new Set((await rareSatsOnCoin(`${crowded.txid}:${crowded.vout}`)).map((r) => r.sat));
  console.log(`[guard] crowded coin ${crowded.txid}:${crowded.vout} value=${crowded.value} rare sats=${rareOnCrowded.size}`);
  expect(rareOnCrowded.size, 'premise: more rare sats than the SDK names one by one').toBeGreaterThan(NAMED_ONE_BY_ONE_MAX);
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  const refused = page.getByTestId('mint-funding-expert-required');
  await expect(refused).toHaveAttribute('data-cause', 'many-assets');
  // The box says what the coin carries, the line over the list says how to go on.
  await expect(refused.getByTestId('mint-funding-expert-required-heading')).toHaveText('Choose a coin for this payment');
  await expect(page.getByTestId('mint-expert-list-line')).toHaveText('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');
  await expect(page.getByTestId('mint-btn')).toBeDisabled();
  const counted = refused.getByTestId('mint-funding-expert-required-raresat');
  await expect(counted.getByTestId('asset-line-count')).toHaveText(`${rareOnCrowded.size}\u00a0rare sats`);
  await counted.getByTestId('asset-line-count').click();
  await expect.poll(
    async () => new Set(await counted.locator('a').evaluateAll((links) => links.map((a) => (a.getAttribute('href') ?? '').replace('/sat/', '')))),
    { message: 'the opened list links every rare sat the index finds on the coin' },
  ).toEqual(rareOnCrowded);
  // The list is longer than its box: it scrolls to its last entry, and its
  // scrollbar takes up room of its own, so it shows that it goes on.
  const listBox = counted.getByTestId('asset-line-items');
  expect(await listBox.evaluate((el) => ({ cut: el.scrollHeight > el.clientHeight, bar: (el as HTMLElement).offsetWidth - el.clientWidth > 0 })))
    .toEqual({ cut: true, bar: true });
  await shot(page, '00-many-assets');
  await listBox.locator('a').last().scrollIntoViewIfNeeded();
  await expect(listBox.locator('a').last()).toBeInViewport();
  await expectFitsPhone(page, counted, 'the opened list');
  // A list fades into the ground it lies on: in the warning, in the coin's
  // card, and on every other ground of the site.
  const card = page.getByTestId('utxo-picker-list').getByTestId('asset-line-count').first();
  await card.click();
  const lists = [
    ...(await listGrounds(listBox, ['', 'c21-notice', 'alert.alert-info', 'alert.alert-danger', 'modal.wallet-connect-modal modal-content'])),
    ...(await listGrounds(page.getByTestId('utxo-picker-list').getByTestId('asset-line-items').first(), [])),
  ];
  expect(lists.filter((l) => l.fades !== l.behind), 'a list whose ends fade into a colour that is not its ground').toEqual([]);
  // The page's orange, a coin card, the warning box, a dialog.
  expect([...new Set(lists.map((l) => l.behind))].sort(), 'premise: the lists lie on every ground the site has')
    .toEqual(['rgb(255, 153, 0)', 'rgb(255, 255, 255)', 'rgb(255, 244, 214)', 'rgb(40, 40, 40)'].sort());

  // ─── 3b. Seed the inscribed coin the mint can spend ──────────────
  const inscribed = await seedInscribedCoin({ address: paymentAddress, valueSats: INSCRIBED_COIN_SATS });
  const inscribedOutpoint = `${inscribed.txid}:${inscribed.vout}`;
  console.log(`[guard] inscribed coin ${inscribedOutpoint} value=${inscribed.value} id=${inscribed.inscriptionId}`);

  // ─── 4. Reload mint; the scan now runs against the real ords ─────
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });

  await openCoinList(page, 'mint-expert');
  const seededRow = page.getByTestId(`utxo-row-${inscribed.txid}-${inscribed.vout}`);
  await expect(seededRow).toBeVisible();
  await shot(page, '01-picker');

  // ─── 5. The coin lands in 'assets' from the real stock ord ───────
  await expect(seededRow).toHaveAttribute('data-bucket', 'assets');
  await expect(
    page.locator('[data-testid^="utxo-row-"]'),
    'premise: the payment address holds only the two seeded coins; a reused regtest wallet holds more, reset the regtest chain',
  ).toHaveCount(2);

  // ─── 6. THE PROOF before the click: the info line names it ───────
  // The SDK's landingInfo, word for word: the inscription by its short id, and
  // the rare sat the coin opens on when there is one, as the index reports it.
  const landingRare = await landingRareInSentence(inscribedOutpoint);
  console.log(`[guard] landing rare sat: ${landingRare ?? 'none'}`);
  const infoLines = page.getByTestId('mint-landing-info-line');
  await expect(infoLines).toHaveCount(1);
  // textContent, not toHaveText: the SDK's no-break space ("block 9") is part
  // of the line, and toHaveText collapses it.
  await expect
    .poll(() => infoLines.first().evaluate((el) => (el.textContent ?? '').replace(/[ \t\n\r]+/g, ' ').trim()))
    .toBe(
      landingRare
        ? keepNumbersOnOneLine(`The new cat is minted on the sat of Inscription ${shortId(inscribed.inscriptionId)}, which is also ${landingRare}. Neither is lost: both stay yours, and the sat now also carries the new cat.`)
        : keepNumbersOnOneLine(`The new cat is minted on the sat of Inscription ${shortId(inscribed.inscriptionId)}. It is not lost: it stays yours and now also carries the new cat.`),
    );
  // Information, not a warning: no checkbox, and no notice line names it again.
  await expect(page.getByTestId('mint-consent-box')).toHaveCount(0);
  await expect(page.getByTestId('mint-asset-notice-inscription')).toHaveCount(0);
  // The gate: the mint proceeds on this coin, the SDK's best fit.
  const mintBtn = page.getByTestId('mint-btn');
  await expect(mintBtn).toBeEnabled();
  await expect(seededRow.getByTestId('utxo-best-fit')).toHaveText('Best fit');
  await expect(page.getByTestId('mint-funding-expert-required')).toHaveCount(0);
  await shot(page, '02-info-line');

  // ─── 7. Mint, sign, read the txid ────────────────────────────────
  const knownPages = new Set(context.pages());
  await mintBtn.click();
  await approveXverseSignPopup({ context, knownPages, onScreenshot: (p) => shot(p, '03-sign') });
  const successCard = page.getByTestId('mint-success');
  await expect(successCard).toBeVisible();
  const href = (await successCard.locator('a').first().getAttribute('href')) ?? '';
  const txid = /\/tx\/([0-9a-f]{64})/.exec(href)?.[1];
  expect(txid, `a txid in the success link ${href}`).toMatch(/^[0-9a-f]{64}$/);
  await shot(page, '04-success');

  // ─── 8. THE PROOF on the chain: stock ord places the inscription on
  //        the new cat's output, at the wallet's own ordinals address ──
  mineBlocks(1);
  await expect.poll(async () => {
    const res = await fetch(`${regtestServiceUrls().ordStock}/inscription/${inscribed.inscriptionId}`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return `stock ord answered ${res.status}`;
    const body = await res.json() as { satpoint: string; address: string | null };
    return `${body.satpoint} ${body.address}`;
  }, { message: 'stock ord places the inscription on the mint output 0, at the ordinals address' }).toBe(`${txid}:0:0 ${ordinalsAddress}`);
});
