/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord), cat21-wallet (.crx)
 * Faked:
 *         /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real electrs.
 * Proves: the orderbook, reached by its nav link, shows the empty book and then the ask a seller
 *         published from the Sell modal, and its Buy button opens place-bid with the ask's
 *         outpoint and payment address; a cat's detail page shows no bids panel without bids and one
 *         row per real bid, highest first, once buyers posted signed bids; browser errors on our
 *         pages fail each test
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  onboardCat21Wallet,
  SeededListedCat,
  rpc,
  mineBlocks,
  waitForElectrsSync,
  installContextErrorGuard,
  approveCat21WalletConnectPopup,
  approveCat21WalletSignPopup,
  approvalGate,
  clickApprovalAndRequireClose,
  waitForApprovalPopup,
  launchWalletContext,
  installLeatherOfflineRoutes,
  installCat21WalletOrdRoutes,
  installCat21WalletApiRoutes,
  closeCat21WalletPage,
  regtestServiceUrls,
  regtestWallet,
} from 'ordpool-sdk/e2e';

import { buildCat21BidPsbt, KnownOrdinalWalletType, Network } from 'ordpool-sdk/core';
import { buildCat21SessionMessage, buildCat21SessionMessageV1 } from 'ordpool-sdk/cat21-session';
import { hex } from '@scure/base';
import { signTestBip322Message, testTaprootAddress } from 'ordpool-sdk/testing';
import { shortId } from './lib/short-id';
import { measureCodeSizes } from './lib/code-size';
import { seedListedCat } from './lib/seed-coins';

// A DISTINCT buyer-ordinals key per bid. The bid upsert key includes
// buyer_ordinals_address, so two bids sharing one address collapse to a single
// row; the orderbook test posts two bids on one cat and expects two rows, so
// each needs its own buyer. The address only receives the cat (output 0) and
// anchors the session, signing no PSBT input (those are the regtest wallet's
// payment coins), so a known per-bid key is safe and lets the test BIP-322-sign
// the session message the POST now requires.
let bidderSeq = 0;
function nextBuyerOrdinalsKey(): Uint8Array {
  bidderSeq += 1;
  return hex.decode(bidderSeq.toString(16).padStart(2, '0').repeat(32));
}

/** Session-token headers for `address`: the text of `build`, BIP-322-signed with `key`. */
function sessionHeadersFor(address: string, key: Uint8Array, build: typeof buildCat21SessionMessage): Record<string, string> {
  const validUntilIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const message = build({ address, validUntilIso });
  const signature = signTestBip322Message({ privateKey: key, message, network: Network.Regtest });
  return {
    'X-Cat21-Session-Address': address,
    'X-Cat21-Session-Valid-Until': validUntilIso,
    'X-Cat21-Session-Signature': signature,
  };
}

/**
 * Everything on these pages is real: the seller's ask is signed by the
 * cat21-wallet extension and posted by the page; the bids are bid PSBTs the
 * SDK builds and bitcoind's wallet signs, posted to the backend, which checks
 * them against cat21-ord and electrs before it stores them.
 *
 * A request the frontend builds wrong (`/api/v1/asks/NaN/NaN`) answers 4xx
 * from the real backend, which the browser error guard turns into a failure.
 *
 * The tests run in order on one context: the empty book is read before the
 * ask is published, and the bids panel is read without bids before the
 * bids are posted.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;
const MINT_PATH = '/dashboard/mint';

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

const ASK_SATS = 21_000;

let context: BrowserContext;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

/** The seller's wallet and the cat it lists. */
let seller: { paymentAddress: string; ordinalsAddress: string };
let listedCat: SeededListedCat;

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({
    path: path.resolve(RESULTS_DIR, `orderbook-bids-${name}.png`),
    fullPage: true,
  });
}

/**
 * Connect cat21-wallet via the mint page and read both addresses from the
 * header popover. A cat21.space flow: the connect button lives on the page.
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

/** Land on the home page and open the orderbook through its nav link. */
async function openOrderbookViaNav(page: Page): Promise<void> {
  await page.goto(FRONTEND_URL, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('nav-orderbook').click();
  await expect(page).toHaveURL(/\/orderbook$/);
  await expect(page.getByTestId('orderbook-heading')).toBeVisible();
}

/**
 * A buyer's bid on `cat`, built by the SDK and signed by bitcoind's wallet
 * (`finalize=false`: input 0, the seller's cat, stays unsigned), posted to the
 * backend. Returns the bid the backend stored.
 */
async function postRealBid(
  cat: SeededListedCat,
  bidSats: number,
  sessionText: typeof buildCat21SessionMessage,
): Promise<{ id: string; bidSats: number; buyerReceiveAddress: string }> {
  const buyerPaymentAddress = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  // A distinct per-bid ordinals key (receives the cat + anchors the session);
  // the regtest wallet still funds and signs the payment coin.
  const buyerOrdinalsKey = nextBuyerOrdinalsKey();
  const buyerReceiveAddress = testTaprootAddress(buyerOrdinalsKey, Network.Regtest);
  const fundTxid = rpc(`-rpcwallet=${regtestWallet()}`, 'sendtoaddress', buyerPaymentAddress, '0.001').trim();
  await waitForElectrsSync(mineBlocks(1));

  type RawTx = { vout: Array<{ value: number; n: number; scriptPubKey: { hex: string; address?: string } }> };
  const fundTx = JSON.parse(rpc('getrawtransaction', fundTxid, '1')) as RawTx;
  const buyerOut = fundTx.vout.find((v) => v.scriptPubKey.address === buyerPaymentAddress);
  if (!buyerOut) throw new Error(`funding tx ${fundTxid} pays nothing to ${buyerPaymentAddress}`);
  const catTx = JSON.parse(rpc('getrawtransaction', cat.txid, '1')) as RawTx;
  const catOut = catTx.vout[cat.vout];

  const built = buildCat21BidPsbt({
    network: Network.Regtest,
    // bitcoind's wallet signs the buyer side; the bid's input sequence is the
    // same for every wallet type, so the type names no particular wallet here.
    walletType: KnownOrdinalWalletType.cat21wallet,
    sellerInput: {
      txid: cat.txid,
      vout: cat.vout,
      value: cat.value,
      scriptPubKey: Buffer.from(catOut.scriptPubKey.hex, 'hex'),
    },
    buyerInputs: [{
      txid: fundTxid,
      vout: buyerOut.n,
      value: Math.round(buyerOut.value * 1e8),
      scriptPubKey: Buffer.from(buyerOut.scriptPubKey.hex, 'hex'),
    }],
    destinations: {
      buyerReceiveAddress,
      sellerPaymentAddress: seller.paymentAddress,
      buyerChangeAddress: buyerPaymentAddress,
    },
    priceSats: bidSats,
    feeSats: 2_000,
  });
  const signed = JSON.parse(rpc(
    `-rpcwallet=${regtestWallet()}`, '-named', 'walletprocesspsbt',
    `psbt=${Buffer.from(built.psbt).toString('base64')}`, 'sign=true', 'finalize=false',
  )) as { psbt: string };

  const res = await fetch(`${BACKEND_URL}/api/v1/bids`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...sessionHeadersFor(buyerReceiveAddress, buyerOrdinalsKey, sessionText) },
    body: JSON.stringify({
      network: 'regtest',
      catTxid: cat.txid,
      catVout: cat.vout,
      cats: [cat.catNumber],
      headlineCatNumber: cat.catNumber,
      bidSats,
      buyerOrdinalsAddress: buyerReceiveAddress,
      buyerPaymentAddress,
      sellerPaymentAddress: seller.paymentAddress,
      psbtBase64: signed.psbt,
    }),
  });
  const body = await res.text();
  expect(res.status, `POST /api/v1/bids answered ${res.status}: ${body}`).toBe(201);
  return { ...(JSON.parse(body) as { id: string; bidSats: number }), buyerReceiveAddress };
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(EXT_PATH, 'manifest.json'))) {
    throw new Error(`CAT-21 wallet extension not unpacked at ${EXT_PATH}.`);
  }
  const tip = Number(rpc('getblockcount').trim());
  if (tip < 101) {
    throw new Error(`regtest tip is ${tip} (<101). The consumer bootstrap should have matured coinbase.`);
  }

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
  const extensionId = worker.url().split('/')[2];
  const primer = await context.newPage();
  await onboardCat21Wallet(primer, extensionId);
  await closeCat21WalletPage(primer);

  const page = await context.newPage();
  seller = await connectAndReadAddresses(page);
  await page.close();

  // The seller's cat, at a size other than the mint postage.
  listedCat = await seedListedCat({ ordinalsAddress: seller.ordinalsAddress, valueSats: 3_000 });
  await expect.poll(
    async () => (await fetch(`${BACKEND_URL}/api/cat/${listedCat.catNumber}`)).status,
    { message: `backend never served /api/cat/${listedCat.catNumber}` },
  ).toBe(200);
  console.log(`[orderbook-bids] seller cat #${listedCat.catNumber} at ${listedCat.txid}:${listedCat.vout}`);
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

test('orderbook: the nav link opens the empty book', async () => {
  const page = await context.newPage();
  await openOrderbookViaNav(page);
  await expect(page.getByTestId('orderbook-empty')).toBeVisible();
  await expect(page.getByTestId('orderbook-row')).toHaveCount(0);
  await shot(page, '01-empty-book');
  await page.close();
});

test('orderbook: an ask published from the Sell modal is a row, and Buy opens place-bid with its params', async () => {
  const N = listedCat.catNumber;
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}/cat/${N}`, { waitUntil: 'domcontentloaded' });

  const sellBtn = page.getByTestId('cat-action-sell');
  await expect(sellBtn).toBeEnabled();
  await sellBtn.click();
  const askInput = page.getByTestId('sell-modal-ask-input');
  // The modal prefills the ask through a binding that renders after the input
  // is visible; typing before it lands appends to it.
  await expect(askInput).toHaveValue(/^\d+$/);
  await askInput.fill(String(ASK_SATS));

  // List publishes: the page asks the wallet to sign the session message,
  // then posts the ask.
  await expect(page.getByTestId('sell-modal-list')).toHaveText(/^\s*List for 21\s000\ssats\s*$/);
  await shot(page, '02-sell-modal');
  // Declined in the wallet: the dialog says so in a sentence, and the next click on List asks anew.
  const denyIn = (p: Page) => p.getByRole('button', { name: /^(deny|cancel|reject)$/i }).first();
  const knownBeforeDeny = new Set(context.pages());
  await page.getByTestId('sell-modal-list').click();
  const declined = await waitForApprovalPopup({
    context,
    knownPages: knownBeforeDeny,
    isApproval: approvalGate({ url: /^chrome-extension:\/\//, control: denyIn }),
  });
  // The visitor reads in the wallet what the signature allows, and where.
  await expect(declined.locator('body')).toContainText(`Sign in to the CAT-21 orderbook at cat21.space with ${seller.ordinalsAddress} until `);
  await shot(declined, '02-sign-in-in-the-wallet');
  await clickApprovalAndRequireClose(denyIn(declined), declined, { label: 'Cat21 Wallet sign-in popup (deny)' });
  await expect(page.getByTestId('sell-modal-orderbook-error')).toContainText(
    /The sign-in with your wallet did not work \(.+\)\. Try again and it asks you once more\./,
  );
  await expect(page.getByTestId('sell-modal-list')).toBeEnabled();
  await shot(page, '02-sign-in-declined');

  const knownBeforeSign = new Set(context.pages());
  await page.getByTestId('sell-modal-list').click();
  await approveCat21WalletSignPopup({ context, knownPages: knownBeforeSign });
  await expect(page.getByTestId('sell-modal-orderbook-success')).toBeVisible();
  await shot(page, '02-listed');
  await page.close();

  const book = await context.newPage();
  await openOrderbookViaNav(book);
  const row = book.getByTestId('orderbook-row');
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId('orderbook-row-cat')).toHaveText(new RegExp(`Cat #${N}\\b`));
  // The SDK money shape: sats grouped with no-break spaces (\s matches them), the USD value of the lane's rate below.
  await expect(row.getByTestId('orderbook-row-price')).toHaveText(/^21\s000\ssats\s*\$\d+\.\d{2}$/);
  await shot(book, '03-book-with-ask');

  // At 320 px a price of 21 BTC, one unbreakable run, stays clear of Buy. The amount is written into the real row:
  // what is under test is the layout, not the number.
  const desktop = book.viewportSize();
  await book.setViewportSize({ width: 320, height: 844 });
  const geometry = await row.evaluate((tr) => {
    const sats = tr.querySelector<HTMLElement>('.ob-sats');
    const buy = tr.querySelector('[data-testid="orderbook-row-buy"]');
    if (!sats || !buy) throw new Error('the row has no price or no Buy');
    const shown = sats.textContent;
    sats.textContent = '2\u00a0100\u00a0000\u00a0000\u00a0sats';
    const s = sats.getBoundingClientRect(), b = buy.getBoundingClientRect(), r = tr.getBoundingClientRect();
    sats.textContent = shown;
    return { covered: s.right > b.left && s.bottom > b.top && s.top < b.bottom, insideRow: s.right <= r.right && b.right <= r.right };
  });
  expect(geometry).toEqual({ covered: false, insideRow: true });
  if (desktop) await book.setViewportSize(desktop);

  await row.getByTestId('orderbook-row-buy').click();
  await expect(book).toHaveURL(/\/dashboard\/trade\/make\?/);
  const url = new URL(book.url());
  expect(url.searchParams.get('catNumber')).toBe(String(N));
  expect(url.searchParams.get('askPrice')).toBe(String(ASK_SATS));
  expect(url.searchParams.get('payTo')).toBe(seller.paymentAddress);
  expect(url.searchParams.get('catTxid')).toBe(listedCat.txid);
  expect(url.searchParams.get('catVout')).toBe(String(listedCat.vout));
  await book.close();
});

test('bids: a cat without bids shows no bids panel', async () => {
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}/cat/${listedCat.catNumber}`, { waitUntil: 'domcontentloaded' });
  // Sell is enabled once the page resolved the cat's owner and outpoint, the
  // same lookup the bids panel waits for.
  await expect(page.getByTestId('cat-action-sell')).toBeEnabled();
  await expect(page.getByTestId('cat-bids-panel')).toHaveCount(0);
  await page.close();
});

test('bids: real bids render one row each, highest first, with the highest in the heading', async () => {
  // Posted lowest first, so the order on the page is the backend's, not the posting order.
  // The backend takes both session texts, so each bid is signed in with another one.
  const low = await postRealBid(listedCat, 21_000, buildCat21SessionMessageV1);
  const high = await postRealBid(listedCat, 30_000, buildCat21SessionMessage);

  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}/cat/${listedCat.catNumber}`, { waitUntil: 'domcontentloaded' });
  const panel = page.getByTestId('cat-bids-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.cat-bids-heading')).toContainText(/2\s+bids\s+on this cat, highest:\s+30\s000\ssats \(\$\d+\.\d{2}\)/);
  const prices = page.getByTestId('cat-bids-row-price');
  await expect(prices).toHaveCount(2);
  await expect(prices.nth(0)).toHaveText(/^\s*30\s000\ssats\s*\$\d+\.\d{2}\s*$/);
  await expect(prices.nth(1)).toHaveText(/^\s*21\s000\ssats\s*\$\d+\.\d{2}\s*$/);
  // Each row names its buyer shortened, the full address in the title.
  const buyers = page.getByTestId('cat-bids-row-buyer').locator('code');
  for (const [i, bid] of [high, low].entries()) {
    await expect(buyers.nth(i)).toHaveText(shortId(bid.buyerReceiveAddress));
    await expect(buyers.nth(i)).toHaveAttribute('title', bid.buyerReceiveAddress);
  }
  // The shortened address is set at the size of its table cell.
  const sizes = await measureCodeSizes(page);
  expect(sizes.measured, 'the bids panel shows its two buyer addresses in code').toBe(2);
  expect(sizes.mismatches).toEqual([]);
  await shot(page, '04-bids-panel');
  // At 390 px every row, the owner's Accept included, stays within the page.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('cat-bids-row-accept')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page is wider than the phone').toBeLessThanOrEqual(0);
  await page.close();
});

test("bids: the owner's Accept on a bid opens the accept page with that bid", async () => {
  // Runs after the test above: the cat carries its two real bids and the
  // connected wallet is the seller's, so each row has an Accept button.
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}/cat/${listedCat.catNumber}`, { waitUntil: 'domcontentloaded' });
  const accept = page.getByTestId('cat-bids-row-accept');
  await expect(accept).toHaveCount(2);

  await accept.first().click();

  // The accept route, not the catch-all start page.
  await expect(page).toHaveURL((url) => url.pathname === '/dashboard/trade/accept');
  await expect(page.getByTestId('accept-bid-heading')).toBeVisible();
  // The link carried the cat's outpoint, and it is the seller's cat.
  const fromUrl = page.getByTestId('accept-bid-cat-from-url');
  await expect(fromUrl).toContainText(`Cat #${listedCat.catNumber}`);
  await expect(fromUrl.locator('code')).toHaveAttribute('title', `${listedCat.txid}:${listedCat.vout}`);
  // And the bid it carried is the highest bid, read as the seller receives it.
  await expect(page.getByTestId('cost-total')).toHaveText(/^30\s000\ssats/);
  await shot(page, '05-bid-accept-opened');
  await page.close();
});
