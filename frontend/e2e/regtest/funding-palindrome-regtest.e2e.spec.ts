/**
 * @test-kind e2e
 * Real:   built frontend with rare palindromes on (scripts/e2e-lane.sh --palindromes on), bitcoind regtest,
 *         ordpool-electrs, cat21-ord, ord-stock, cat21-indexer backend, Xverse 2.3.2 (.crx, seeded user-data-dir)
 * Faked:  /api/v1/fees/precise -> fees-electrs-stub (static DEFAULT_FEES); every other /api/* path is proxied to the
 *         real electrs. Xverse's vendor backends -> installXverseOfflineRoutes (ordpool-sdk/e2e, captured)
 * Proves: a regtest coin that holds a few-digit palindrome sat on its first sat (the SDK's seedPalindromeCoin, its
 *         own coin, not the clean fixture) is named by the real scan: the picker card carries the SDK's rare-sat line
 *         for that sat, linked to /sat/<n>; the SDK's info line names it (it stays the wallet's own under the new
 *         cat); and the notice above the mint button names every rare sat further into the coin, read from the
 *         index, and not the seeded one, before any click and before the button
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext } from '@playwright/test';
import { keepNumbersOnOneLine } from 'ordpool-sdk/core';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  approveXverseConnect,
  installContextErrorGuard,
  installXverseOfflineRoutes,
  launchWalletContext,
  regtestServiceUrls,
  rpc,
  unlockXverse,
} from 'ordpool-sdk/e2e';
import { landingRareInSentence, rareSatsOnCoin } from './lib/landing-rare-sat';
import { openCoinList } from './lib/open-coin-list';
import { seedPalindromeCoin } from './lib/seed-coins';

/**
 * E2E (regtest): rare palindrome sats on cat21.space, with the check on.
 *
 * `seedPalindromeCoin` sends the Xverse payment address one 300 000-sat coin
 * taken from the earliest unspent coinbase, past its block start, and returns
 * the first few-digit palindrome sat in it. It is the payment address's only
 * coin, so the pool is dirty-only: Xverse keeps a separate payment address, so
 * the SDK spends the coin under the asset notice (HQ "Never let a user spend an
 * asset to the miners by accident", second row), and the notice must name the
 * palindrome before the click.
 *
 * A sat can carry more than one form (on an early block it is also a
 * paliblock), so the spec looks for the few-digit line among the lines that
 * name the seeded sat, not for the first or the only rare-sat line.
 *
 * The same coin is plain bitcoin with the check off; the lane builds this spec
 * with `--palindromes on`, and every other lane with off.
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

  const workingDir = `${SEED_USER_DATA_DIR}.palindrome-${process.pid}-${Date.now()}`;
  fs.cpSync(SEED_USER_DATA_DIR, workingDir, { recursive: true });
  for (const stale of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    fs.rmSync(path.join(workingDir, stale), { force: true });
  }

  // No /output mock: the scan reads the real stock ord (sat ranges) and cat21-ord.
  context = await launchWalletContext({ wallet: 'xverse', extensionPath: EXT_PATH, userDataDir: workingDir });
  await installXverseOfflineRoutes(context);
  browserErrorGuard = installContextErrorGuard(context);

  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  extensionId = worker.url().split('/')[2];
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

test('a seeded palindrome sat is named on the card and in the info line; the notice above the mint button names the rare sats further into the coin', async () => {
  const primer = await unlockXverse(context, extensionId);
  await primer.close();

  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('mint-cta')).toBeVisible();
  await approveXverseConnect(context, async () => {
    await page.getByTestId('wallet-connect-btn').first().click();
    await page.getByTestId('wallet-pick-xverse').first().click();
  });

  // Payment address from the empty state (no coins yet).
  const noUtxos = page.getByTestId('mint-no-utxos');
  await expect(noUtxos, 'premise: the Xverse payment address starts empty; a reused regtest chain holds coins, reset it').toBeVisible();
  const paymentAddress = ((await noUtxos.locator('code').first().textContent()) ?? '').trim();
  expect(paymentAddress).toMatch(/^bcrt1q/);

  const seeded = await seedPalindromeCoin({ address: paymentAddress, valueSats: 300_000 });
  console.log(`[palindrome] coin ${seeded.txid}:${seeded.vout} value=${seeded.value} sat=${seeded.sat}`);

  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  await openCoinList(page, 'mint-expert');
  const row = page.getByTestId(`utxo-row-${seeded.txid}-${seeded.vout}`);
  await expect(row).toHaveAttribute('data-bucket', 'assets');
  await expect(page.locator('[data-testid^="utxo-row-"]'), 'premise: the seeded coin is the payment address\'s only coin').toHaveCount(1);

  // The seeded sat can be named more than once: as its few-digit form (1D, 2D
  // or 3D palindrome, what seedPalindromeCoin seeds) and, on an early block
  // whose height is itself a palindrome, as a paliblock too. The spec looks
  // for the few-digit line among the lines for that sat.
  const satHref = `/sat/${seeded.sat}`;
  const fewDigit = new RegExp(`Rare sat: [123]D palindrome ${seeded.sat}`);
  const cardLines = row.locator(`[data-testid="utxo-content-line"]:has(a[href="${satHref}"])`);
  await expect(cardLines.filter({ hasText: fewDigit })).toHaveCount(1);

  // What the index finds on the coin, read through the SDK's scan: the seeded
  // sat on the coin's first sat (where the new cat goes) and the other rare
  // sats further into the coin.
  const rares = await rareSatsOnCoin(`${seeded.txid}:${seeded.vout}`);
  const landing = rares.filter((r) => r.offset === 0);
  expect(landing.map((r) => r.sat), `premise: the seeded sat ${seeded.sat} is the coin's first sat`).toContain(String(seeded.sat));
  const away = [...new Set(rares.filter((r) => r.offset > 0).map((r) => r.sat))];
  expect(away.length, 'premise: the coin holds rare sats away from its first sat').toBeGreaterThan(0);

  // The seeded sat stays the wallet's own under the new cat: one info line,
  // the SDK's words, and no notice line for it.
  const info = page.getByTestId('mint-landing-info-line');
  await expect(info).toHaveCount(1);
  const landingRare = await landingRareInSentence(`${seeded.txid}:${seeded.vout}`);
  await expect
    .poll(() => info.first().evaluate((el) => (el.textContent ?? '').replace(/[ \t\n\r]+/g, ' ').trim()))
    .toBe(keepNumbersOnOneLine(`The new cat is minted on ${landingRare}. The rare sat is not lost: it stays yours and now carries the new cat.`));
  expect(landingRare, 'the info line names the seeded sat').toContain(String(seeded.sat));

  // The rare sats further into the coin leave it with the mint: the notice
  // names each of them, linked to its sat page, and not the seeded one.
  const notice = page.getByTestId('mint-asset-notice');
  await expect(notice).toBeVisible();
  for (const sat of away) {
    await expect(notice.locator(`[data-testid="mint-asset-notice-raresat"][href="/sat/${sat}"]`).first(), `the notice names the rare sat ${sat}`).toBeVisible();
  }
  await expect(notice.locator(`[data-testid="mint-asset-notice-raresat"][href="${satHref}"]`)).toHaveCount(0);

  // Before the button, and the button follows the funding rule (separate payment address: proceed under the notice).
  const cta = page.getByTestId('mint-btn');
  await expect(cta).toBeEnabled();
  const noticeFirst = await notice.evaluate(
    (n, ctaHandle) => (n.compareDocumentPosition(ctaHandle as Node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    await cta.elementHandle(),
  );
  expect(noticeFirst, 'the notice stands before the mint button').toBe(true);

  await page.screenshot({ path: path.resolve(RESULTS_DIR, 'funding-palindrome-01-notice.png'), fullPage: true });
});
