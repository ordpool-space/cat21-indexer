/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, rbitcoin, cat21-ord (E2E_ORD_HOST_PORT),
 *         ord-stock (E2E_ORD_STOCK_HOST_PORT), cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from
 *         cat21-ord), cat21-wallet (.crx)
 * Faked:  /api/v1/fees/precise -> fees-esplora-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real
 *         rbitcoin. No /output mock: the cat UTXO read hits both real ords.
 * Proves: a sat that carries more than one asset (a cat and its bonus cat; a cat and an ord inscription)
 *         moves as one through transfer, place-bid and accept on cat21.space. Before the click, the page
 *         names every asset on the sat, each linked, at 1280 and 390 px; after it, the receiver holds all
 *         of them, read from cat21-ord and stock ord. A cat UTXO with an inscription on ANOTHER sat is
 *         refused, and the refusal names the cat and the inscription before anything is signed. A cat coin
 *         with a second cat on another sat cannot be listed (that cat is away from offset 0): the Sell
 *         modal names both cats before the click, the orderbook opt-in is off, and the backend holds no
 *         ask. A rare sat on the cat's coin is named before the click: beside a box when it goes to the
 *         recipient or the buyer, as an information line without a box when it stays the wallet's own.
 *         Where more is on the coin than the wallet names, its sentence names the cat first and counts the rest.
 *
 * LOAD-BEARING for the sat rule on cat21.space (SDK mapping rows OFA-14 and SEND-02; bid and accept
 * name every item on the coin as ord #4590 does): the only spec that drives this shape through our own
 * pages and a real wallet. The unit specs fake the cat UTXO read and cannot see a page that hides the
 * list or a port wired to the wrong index. Do not delete it as redundant with cat-sat-assets.spec.
 *
 * The fixtures are built on the chain the way our own architecture builds them
 * (lib/sat-unit-fixtures.ts): a lockTime-21 transfer mints a bonus cat onto the moved cat's sat, a
 * lockTime-21 inscribe puts a cat onto the inscription's sat.
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';

import {
  approveCat21WalletConnectPopup,
  approveCat21WalletSignPopup,
  closeCat21WalletPage,
  fundCommonSats,
  getTx,
  installCat21WalletOrdRoutes,
  installCat21WalletApiRoutes,
  installContextErrorGuard,
  installLeatherOfflineRoutes,
  getStockOrdSatPlace,
  launchWalletContext,
  mineBlocks,
  onboardCat21Wallet,
  regtestServiceUrls,
  regtestWallet,
  rpc,
  seedCatCoin,
  waitForEsploraSync,
  waitForOrdStockSync,
  waitForOrdSync,
  waitForTxConfirmed,
} from 'ordpool-sdk/e2e';
import { buildCat21BidPsbt, keepNumbersOnOneLine, KnownOrdinalWalletType, Network } from 'ordpool-sdk/core';

import { CROWDED_INSCRIPTIONS, readSatUnit, SatUnit, SatUnitKind, seedSatUnit } from './lib/sat-unit-fixtures';
import { expectFitsPhone } from './lib/fits-phone';
import { shortId } from './lib/short-id';
import { expectNoConsent, expectWholeCoinAt, openTransferFromCatPage, tickConsent, transferTxid } from './lib/consent-transfer';
import { seedListedCat } from './lib/seed-coins';
import { givesAwayStatement, walletAssetNames } from './lib/wallet-statement';

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
/** What bitcoind's wallet bids for a coin (`bitcoindBid`). */
const BID_PRICE_SATS = 21_000;

let context: BrowserContext;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;
let wallet: { paymentAddress: string; ordinalsAddress: string };

// Not serial: each test seeds its own coin, so a failure early in the file never hides a later row.

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({ path: path.resolve(RESULTS_DIR, `sat-unit-${name}.png`), fullPage: true });
}

const bitcoindAddress = (type: 'bech32' | 'bech32m'): string =>
  rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', type).trim();

async function confirmed(txid: string): Promise<void> {
  const tip = mineBlocks(1);
  await waitForEsploraSync(tip);
  await waitForTxConfirmed(txid);
  await waitForOrdSync(tip);
  await waitForOrdStockSync(tip);
}

/** Connect cat21-wallet via the mint page and read both of its addresses. */
async function connectAndReadAddresses(page: Page): Promise<{ paymentAddress: string; ordinalsAddress: string }> {
  await page.goto(`${FRONTEND_URL}/dashboard/mint`, { waitUntil: 'domcontentloaded' });
  const connectedBtn = page.getByTestId('wallet-connected-btn');
  await expect(connectedBtn.or(page.getByTestId('mint-cta'))).toBeVisible();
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
  const ordEl = page.getByTestId('wallet-ordinals-address-full');
  await expect(ordEl).toHaveText(/^bcrt1p/);
  const result = { paymentAddress: (await payEl.textContent())!.trim(), ordinalsAddress: (await ordEl.textContent())!.trim() };
  await connectedBtn.click();
  return result;
}

/**
 * Before the click: the page shows the list of everything on the sat, or its
 * error line. A refusal (the SDK's `cat-utxo-refused` sentence) fails here
 * with its own text as the cause. Every asset is named and linked; no link
 * points at a sat page; the list is visible at 1280 and at 390.
 */
async function expectSatAssetsBeforeClick(page: Page, prefix: string, unit: SatUnit, name: string): Promise<void> {
  const list = page.getByTestId(`${prefix}-sat-assets`);
  const error = page.getByTestId(`${prefix}-error`);
  await expect(list.or(error)).toBeVisible();
  if (await error.isVisible()) {
    throw new Error(`${prefix}: the page refused the sat instead of naming it: ${await error.innerText()}`);
  }
  for (const n of unit.catNumbers) {
    await expect(list.getByRole('link', { name: `Cat #${n}`, exact: true })).toHaveAttribute('href', `/cat/${n}`);
  }
  for (const id of unit.inscriptionIds) {
    await expect(list.getByRole('link', { name: `inscription ${id}`, exact: true })).toHaveAttribute('href', new RegExp(`artifact=${id}$`));
  }
  await expect(page.locator('a[href*="/sat/null"]')).toHaveCount(0);
  for (const [label, size] of [['1280', DESKTOP], ['390', PHONE]] as const) {
    await page.setViewportSize(size);
    await list.scrollIntoViewIfNeeded();
    await expect(list).toBeInViewport();
    await shot(page, `${name}-before-click-${label}`);
  }
  await page.setViewportSize(DESKTOP);
}

/**
 * The txid in the success card's explorer link. If the page shows its error
 * line instead (the SDK refused when the person clicked), fail with that text.
 */
async function successTxid(page: Page, prefix: string): Promise<string> {
  const card = page.getByTestId(`${prefix}-success`);
  const error = page.getByTestId(`${prefix}-error`);
  await expect(card.or(error)).toBeVisible();
  if (await error.isVisible()) {
    throw new Error(`${prefix}: the click was refused: ${await error.innerText()}`);
  }
  const href = await card.locator('a').first().getAttribute('href');
  const match = href?.match(/\/tx\/([0-9a-f]{64})/);
  if (!match) throw new Error(`no txid in the success link ${href}`);
  return match[1];
}

/** Output 0 of `txid` pays `address` and carries every asset of `unit` (and possibly a new bonus cat). */
async function expectUnitAt(txid: string, unit: SatUnit, address: string): Promise<SatUnit> {
  await confirmed(txid);
  const tx = await getTx(txid);
  expect(tx.vout[0].scriptpubkey_address).toBe(address);
  const after = await readSatUnit(txid, 0, tx.vout[0].value);
  for (const n of unit.catNumbers) expect(after.catNumbers).toContain(n);
  expect(after.inscriptionIds).toEqual(expect.arrayContaining(unit.inscriptionIds));
  expect(after.satpoints).toEqual([`${txid}:0:0`]);
  return after;
}

/**
 * A bid for `unit` that bitcoind's wallet funds and signs on the buyer
 * side, the way a third party hands the seller a bid: the seller's input
 * stays unsigned, the seller is paid at the wallet's payment address.
 * `catOutputSats` gives the buyer less than the whole coin in output 0: the
 * coin's other sats then fall into the seller's payment.
 */
async function bitcoindBid(unit: { txid: string; vout: number; value: number }, catOutputSats = unit.value): Promise<{ bid: string; buyerReceive: string }> {
  const buyerPayment = bitcoindAddress('bech32');
  const buyerReceive = bitcoindAddress('bech32m');
  const buyerChange = bitcoindAddress('bech32');
  const fundTxid = rpc(`-rpcwallet=${regtestWallet()}`, 'sendtoaddress', buyerPayment, '0.001').trim();
  await confirmed(fundTxid);
  const fundTx = await getTx(fundTxid);
  const fundVout = fundTx.vout.findIndex((o) => o.scriptpubkey_address === buyerPayment);
  const unitTx = await getTx(unit.txid);
  const built = buildCat21BidPsbt({
    network: Network.Regtest,
    // bitcoind's wallet signs the buyer side; the bid's input sequence is the
    // same for every wallet type, so the type names no particular wallet here.
    walletType: KnownOrdinalWalletType.cat21wallet,
    sellerInput: { txid: unit.txid, vout: unit.vout, value: unit.value, scriptPubKey: hex.decode(unitTx.vout[unit.vout].scriptpubkey) },
    buyerInputs: [{ txid: fundTxid, vout: fundVout, value: fundTx.vout[fundVout].value, scriptPubKey: hex.decode(fundTx.vout[fundVout].scriptpubkey) }],
    destinations: { buyerReceiveAddress: buyerReceive, sellerPaymentAddress: wallet.paymentAddress, buyerChangeAddress: buyerChange },
    priceSats: BID_PRICE_SATS,
    feeSats: 2_000,
  });
  const psbt = catOutputSats === unit.value ? built.psbt : withCatOutput(built.psbt, catOutputSats);
  const bid = (JSON.parse(rpc(`-rpcwallet=${regtestWallet()}`, '-named', 'walletprocesspsbt', `psbt=${base64.encode(psbt)}`, 'sign=true', 'finalize=false')) as { psbt: string }).psbt;
  return { bid, buyerReceive };
}

/** The same unsigned bid with `sats` in output 0; what that leaves is added to the buyer's change, output 2. */
function withCatOutput(psbt: Uint8Array, sats: number): Uint8Array {
  const from = btc.Transaction.fromPSBT(psbt);
  const left = from.getOutput(0).amount! - BigInt(sats);
  const bid = new btc.Transaction({ version: 2, lockTime: from.lockTime });
  for (let i = 0; i < from.inputsLength; i++) bid.addInput(from.getInput(i));
  for (let i = 0; i < from.outputsLength; i++) {
    const output = from.getOutput(i);
    bid.addOutput({ ...output, amount: output.amount! + (i === 0 ? -left : i === 2 ? left : 0n) });
  }
  return bid.toPSBT();
}

/** The accept page for `bid` on the wallet's coin, from the buyer's one-click link. */
async function openAccept(bid: string, coin: { txid: string; vout: number }): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize(DESKTOP);
  const url = new URL(`${FRONTEND_URL}/dashboard/trade/accept`);
  url.searchParams.set('bid', bid);
  url.searchParams.set('catTxid', coin.txid);
  url.searchParams.set('catVout', String(coin.vout));
  await page.goto(url.toString(), { waitUntil: 'domcontentloaded' });
  return page;
}

/** Viewport screenshots (what a person sees without scrolling) at 1280 and 390, the CTA scrolled into view. */
async function shotAroundCta(page: Page, cta: ReturnType<Page['getByTestId']>, name: string, alsoInView?: ReturnType<Page['getByTestId']>): Promise<void> {
  for (const [label, size] of [['1280', DESKTOP], ['390', PHONE]] as const) {
    await page.setViewportSize(size);
    await cta.scrollIntoViewIfNeeded();
    await expect(cta).toBeInViewport();
    if (alsoInView) await expect(alsoInView).toBeInViewport();
    await page.screenshot({ path: path.resolve(RESULTS_DIR, `sat-unit-${name}-${label}.png`) });
  }
  await page.setViewportSize(DESKTOP);
}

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
  context = await launchWalletContext({ wallet: 'cat21wallet', extensionPath: EXT_PATH });
  await installLeatherOfflineRoutes(context);
  await installCat21WalletOrdRoutes(context);
  await installCat21WalletApiRoutes(context, { backendUrl: regtestServiceUrls().feesStub });
  browserErrorGuard = installContextErrorGuard(context);

  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const extensionId = worker.url().split('/')[2];
  const primer = await context.newPage();
  await onboardCat21Wallet(primer, extensionId);
  await closeCat21WalletPage(primer);

  const page = await context.newPage();
  wallet = await connectAndReadAddresses(page);
  await page.close();
  // Clean funding for the transfers' fees and the bids' price.
  await fundCommonSats(wallet.paymentAddress, 0.02);
  browserErrorGuard.assertClean();
});

test.afterEach(() => {
  browserErrorGuard.assertClean();
});

test.afterAll(async () => {
  await context?.close();
});

const KINDS: Array<[SatUnitKind, string]> = [
  ['bonus-cat', 'a cat and its bonus cat'],
  ['inscription', 'a cat and an ord inscription'],
];

for (const [kind, what] of KINDS) {
  test(`transfer moves a sat with ${what} as one`, async () => {
    const unit = await seedSatUnit(kind, wallet.ordinalsAddress);
    console.log(`[transfer:${kind}] unit ${JSON.stringify(unit)}`);
    const recipient = bitcoindAddress('bech32m');

    const page = await context.newPage();
    await page.setViewportSize(DESKTOP);
    const url = new URL(`${FRONTEND_URL}/dashboard/transfer`);
    await waitForBackendCat(unit.catNumbers[0]);
    url.searchParams.set('catNumber', String(unit.catNumbers[0]));
    url.searchParams.set('catTxid', unit.txid);
    url.searchParams.set('catVout', String(unit.vout));
    await page.goto(url.toString(), { waitUntil: 'domcontentloaded' });
    await page.getByTestId('transfer-recipient-input').fill(recipient);

    await expectSatAssetsBeforeClick(page, 'transfer', unit, `transfer-${kind}`);

    const cta = page.getByTestId('transfer-cta');
    await expect(cta).toBeEnabled();
    const knownBefore = new Set(context.pages());
    await cta.click();
    await approveCat21WalletSignPopup({
      context,
      knownPages: knownBefore,
      assetStatement: givesAwayStatement({ names: walletAssetNames(unit), valueSats: unit.value, to: recipient }),
    });
    const txid = await successTxid(page, 'transfer');

    const after = await expectUnitAt(txid, unit, recipient);
    console.log(`[transfer:${kind}] at the recipient: ${JSON.stringify(after)}`);
    await page.close();
  });

  test(`place-bid buys a sat with ${what} as one`, async () => {
    const seller = bitcoindAddress('bech32m');
    const sellerPayment = bitcoindAddress('bech32');
    const unit = await seedSatUnit(kind, seller);
    console.log(`[place-bid:${kind}] unit ${JSON.stringify(unit)}`);
    await waitForBackendCat(unit.catNumbers[0]);

    const page = await context.newPage();
    await page.setViewportSize(DESKTOP);
    await page.goto(`${FRONTEND_URL}/dashboard/trade/make`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('place-bid-cat-number-input').fill(String(unit.catNumbers[0]));
    await page.getByTestId('place-bid-lookup-cta').click();
    await expect(page.getByTestId('place-bid-resolved')).toBeVisible();
    await page.getByTestId('place-bid-seller-payment-input').fill(sellerPayment);
    await page.getByTestId('place-bid-price-input').fill('1000');

    await expectSatAssetsBeforeClick(page, 'place-bid', unit, `place-bid-${kind}`);

    const cta = page.getByTestId('place-bid-cta');
    await expect(cta).toBeEnabled();
    const knownBefore = new Set(context.pages());
    await cta.click();
    await approveCat21WalletSignPopup({ context, knownPages: knownBefore });
    const made = page.getByTestId('place-bid-success');
    const madeError = page.getByTestId('place-bid-error');
    await expect(made.or(madeError)).toBeVisible();
    if (await madeError.isVisible()) throw new Error(`place-bid: the click was refused: ${await madeError.innerText()}`);
    await page.getByTestId('place-bid-raw-bid-summary').click();
    const bid = (await page.getByTestId('place-bid-artifact-textarea').inputValue()).trim();

    // The seller (bitcoind) signs its cat input and broadcasts.
    const processed = JSON.parse(rpc(`-rpcwallet=${regtestWallet()}`, '-named', 'walletprocesspsbt', `psbt=${bid}`, 'sign=true', 'finalize=true')) as { psbt: string; hex?: string };
    const settleHex = processed.hex ?? (JSON.parse(rpc('finalizepsbt', processed.psbt)) as { hex: string }).hex;
    const settleTxid = rpc('sendrawtransaction', settleHex).trim();

    const after = await expectUnitAt(settleTxid, unit, wallet.ordinalsAddress);
    console.log(`[place-bid:${kind}] at the buyer: ${JSON.stringify(after)}`);
    await page.close();
  });

  test(`accept sells a sat with ${what} as one`, async () => {
    const unit = await seedSatUnit(kind, wallet.ordinalsAddress);
    console.log(`[accept:${kind}] unit ${JSON.stringify(unit)}`);

    // The buyer (bitcoind) funds and signs a bid for the wallet's sat.
    const { bid, buyerReceive } = await bitcoindBid(unit);
    const page = await openAccept(bid, unit);

    await expectSatAssetsBeforeClick(page, 'accept-bid', unit, `accept-${kind}`);

    const cta = page.getByTestId('accept-bid-sign-cta');
    await expect(cta).toBeEnabled();
    const knownBefore = new Set(context.pages());
    await cta.click();
    await approveCat21WalletSignPopup({
      context,
      knownPages: knownBefore,
      assetStatement: givesAwayStatement({ names: walletAssetNames(unit), valueSats: unit.value, to: buyerReceive, paidSats: BID_PRICE_SATS + unit.value }),
    });
    const txid = await successTxid(page, 'accept-bid');

    const after = await expectUnitAt(txid, unit, buyerReceive);
    console.log(`[accept:${kind}] at the buyer: ${JSON.stringify(after)}`);
    await page.close();
  });
}

test('accept: a coin with only its cat keeps Accept enabled and shows no refusal', async () => {
  const cat = await seedListedCat({ ordinalsAddress: wallet.ordinalsAddress, valueSats: 546 });
  await confirmed(cat.txid);
  const unit = await readSatUnit(cat.txid, cat.vout, cat.value);
  expect(unit.catNumbers).toHaveLength(1);
  expect(unit.inscriptionIds).toHaveLength(0);
  expect(unit.satpoints).toEqual([`${cat.txid}:${cat.vout}:0`]);
  const { bid } = await bitcoindBid(cat);

  const page = await openAccept(bid, cat);
  const cta = page.getByTestId('accept-bid-sign-cta');
  await expect(cta).toBeEnabled();
  await expect(cta).toHaveText('Accept for 21 000 sats');
  await expect(page.getByTestId('accept-bid-error')).toHaveCount(0);
  await shotAroundCta(page, cta, 'accept-lone-cat');
  await page.close();
});

test('accept: a coin with a second cat away from offset 0 is refused before the click, the sentence beside the disabled button', async () => {
  const unit = await seedSatUnit('second-cat', wallet.ordinalsAddress);
  console.log(`[accept:second-cat] unit ${JSON.stringify(unit)}`);
  const { bid } = await bitcoindBid(unit);

  const page = await openAccept(bid, unit);
  const cta = page.getByTestId('accept-bid-sign-cta');
  const error = page.getByTestId('accept-bid-error');
  // The SDK's sentence (bidAcceptRefusal 'offset-not-zero') names the cat
  // that does not sit at offset 0; which one that is, is the merge's layout.
  const sentence = (n: number) => keepNumbersOnOneLine(`Cat #${n} does not sit on the first sat of this coin. A coin like this cannot be traded for now.`);
  await expect(error).toHaveText(new RegExp(`^(${unit.catNumbers.map((n) => sentence(n).replace(/[.#]/g, '\\$&')).join('|')})$`));
  await expect(cta).toBeDisabled();
  // Both cats are still named and linked before the click, led as the coin's
  // content, not as one sat.
  await expect(page.getByTestId('accept-bid-sat-assets').locator('p').first()).toHaveText('On this coin:');
  for (const n of unit.catNumbers) {
    await expect(page.getByTestId('accept-bid-sat-assets').getByRole('link', { name: `Cat #${n}`, exact: true })).toHaveAttribute('href', `/cat/${n}`);
  }
  await shotAroundCta(page, cta, 'accept-offset-refused', error);
  await page.close();
});

test('a cat UTXO with an inscription on another sat is refused, and the refusal names the cat and the inscription', async () => {
  const unit = await seedSatUnit('other-sat', wallet.ordinalsAddress);
  console.log(`[other-sat] unit ${JSON.stringify(unit)}`);

  const page = await context.newPage();
  await page.setViewportSize(DESKTOP);
  const url = new URL(`${FRONTEND_URL}/dashboard/transfer`);
  await waitForBackendCat(unit.catNumbers[0]);
  url.searchParams.set('catNumber', String(unit.catNumbers[0]));
  url.searchParams.set('catTxid', unit.txid);
  url.searchParams.set('catVout', String(unit.vout));
  await page.goto(url.toString(), { waitUntil: 'domcontentloaded' });
  await page.getByTestId('transfer-recipient-input').fill(bitcoindAddress('bech32m'));

  const error = page.getByTestId('transfer-error');
  await expect(error).toBeVisible();
  // The SDK's sentence (catUtxoRefusal 'additional-inscriptions') names
  // everything on the coin: what shares the cat's sat, then what sits on
  // another sat.
  await expect(error).toHaveText(
    `This coin carries Cat #${unit.catNumbers[0]} and, on another sat, Inscription ${shortId(unit.inscriptionIds[0])}. Moving it would move all of them.`,
  );
  await expect(page.getByTestId('transfer-cta')).toBeDisabled();
  for (const [label, size] of [['1280', DESKTOP], ['390', PHONE]] as const) {
    await page.setViewportSize(size);
    await error.scrollIntoViewIfNeeded();
    await expect(error).toBeInViewport();
    await shot(page, `other-sat-refused-${label}`);
  }
  await page.close();
});

test('row 1: from the cat page, a cat coin with an inscription on another sat goes to a foreign address only after the box is ticked, and the recipient holds all of it', async () => {
  const unit = await seedSatUnit('other-sat', wallet.ordinalsAddress);
  console.log(`[row1] unit ${JSON.stringify(unit)}`);
  const recipient = bitcoindAddress('bech32m');

  const page = await context.newPage();
  await page.setViewportSize(DESKTOP);
  await openTransferFromCatPage(page, unit, recipient);
  await tickConsent(page, {
    statements: [keepNumbersOnOneLine(`I know that Inscription ${shortId(unit.inscriptionIds[0])} goes to the recipient (${recipient}).`)],
    fullIds: [unit.inscriptionIds[0]],
  });
  await shot(page, 'row1-ticked');

  const knownBefore = new Set(context.pages());
  await page.getByTestId('transfer-cta').click();
  await approveCat21WalletSignPopup({
    context,
    knownPages: knownBefore,
    assetStatement: givesAwayStatement({ names: walletAssetNames(unit), valueSats: unit.value, to: recipient }),
  });
  const txid = await transferTxid(page);
  const after = await expectWholeCoinAt(txid, unit, recipient);
  console.log(`[row1] at the recipient: ${JSON.stringify(after)}`);
  await page.close();
});

test('from the cat page, a cat coin with twelve inscriptions behind the cat: the wallet names the cat first, then two inscriptions, and counts the rest', async () => {
  const unit = await seedSatUnit('crowded', wallet.ordinalsAddress);
  console.log(`[crowded] unit ${JSON.stringify(unit)}`);
  const recipient = bitcoindAddress('bech32m');

  const page = await context.newPage();
  await page.setViewportSize(DESKTOP);
  await openTransferFromCatPage(page, unit, recipient);
  await tickConsent(page, { statements: [keepNumbersOnOneLine(`I know that ${CROWDED_INSCRIPTIONS} inscriptions on this coin go to the recipient (${recipient}).`)], fullIds: [] });

  // Without the cat-first rule the cat would stand behind the count: the wallet reads the inscriptions first.
  const assetStatement = givesAwayStatement({ names: walletAssetNames(unit), valueSats: unit.value, to: recipient });
  const [first, second] = unit.inscriptionIds.map(shortId);
  expect(assetStatement).toContain(`I give away Cat #${unit.catNumbers[0]}, Inscription ${first}, Inscription ${second} and ${CROWDED_INSCRIPTIONS - 2} more and the `);

  const knownBefore = new Set(context.pages());
  await page.getByTestId('transfer-cta').click();
  await approveCat21WalletSignPopup({
    context,
    knownPages: knownBefore,
    screenshot: async (p) => { await shot(p, 'crowded-sign-approval'); },
    assetStatement,
  });
  const txid = await transferTxid(page);
  await expectWholeCoinAt(txid, unit, recipient);
  await page.close();
});

test('a cat coin with a second cat on another sat cannot be listed: the Sell modal says why before the click, and nothing is posted', async () => {
  const unit = await seedSatUnit('second-cat', wallet.ordinalsAddress);
  console.log(`[second-cat] unit ${JSON.stringify(unit)}`);
  const [catA, catB] = unit.catNumbers;
  await waitForBackendCat(catA);

  const page = await context.newPage();
  await page.setViewportSize(DESKTOP);
  await page.goto(`${FRONTEND_URL}/cat/${catA}`, { waitUntil: 'domcontentloaded' });
  const sell = page.getByTestId('cat-action-sell');
  await expect(sell).toBeEnabled();
  await sell.click();

  // The ask names both cats, so ord's accept rule takes the coin; the
  // SDK's sentence (bidAcceptRefusal 'offset-not-zero') names the cat that
  // does not sit at offset 0. Which of the two that is, is the fixture's
  // chain layout, so either is the right answer.
  const refused = page.getByTestId('sell-modal-coin-refused');
  await expect(refused).toBeVisible();
  const sentence = (offStart: number) =>
    `Cat #${offStart} does not sit on the first sat of this coin. A coin like this cannot be traded for now.`;
  const text = (await refused.textContent())?.replace(/\s+/g, ' ').trim();
  expect([`This cat can't be listed. ${sentence(catA)}`, `This cat can't be listed. ${sentence(catB)}`]).toContain(text);

  // Both cats are named and linked (money-path rule), and there is nothing to
  // list or share: an accept would refuse every bid this coin brings.
  const assets = page.getByTestId('sell-modal-sat-asset-cat');
  await expect(assets).toHaveCount(2);
  await expect(assets.getByRole('link', { name: `Cat #${catA}` })).toHaveAttribute('href', `/cat/${catA}`);
  await expect(assets.getByRole('link', { name: `Cat #${catB}` })).toHaveAttribute('href', `/cat/${catB}`);
  await expect(page.getByTestId('sell-modal-ask-input')).toHaveCount(0);
  await expect(page.getByTestId('sell-modal-list')).toHaveCount(0);
  await expect(page.getByTestId('sell-modal-permalink')).toHaveCount(0);

  for (const [label, size] of [['1280', DESKTOP], ['390', PHONE]] as const) {
    await page.setViewportSize(size);
    await refused.scrollIntoViewIfNeeded();
    await expect(refused).toBeInViewport();
    await shot(page, `second-cat-ask-refused-${label}`);
  }

  // No ask reaches the backend.
  const ask = await fetch(`${BACKEND_URL}/api/v1/asks/cat/${catA}`);
  expect(ask.status).toBe(200);
  expect(await ask.json()).toBeNull();
  await page.close();
});

/** Where the rare sat sits on the cat coins of the tests below. */
const RARE_AT = 5_000;

/** A 10 000-sat coin of the wallet: its cat on the first sat, a sat stock ord calls uncommon at `RARE_AT`, nothing else. */
async function seedCatWithRareSat(): Promise<{ unit: SatUnit; sat: number; block: number }> {
  const coin = await seedCatCoin({ ordinalsAddress: wallet.ordinalsAddress, valueSats: 10_000, extras: { rareSatAt: RARE_AT } });
  if (!coin.rareSat) throw new Error('seedCatCoin returned no rare sat');
  expect(coin.rareSat.rarity).toBe('uncommon');
  const unit = await readSatUnit(coin.txid, coin.vout, coin.value);
  const { block } = await getStockOrdSatPlace(coin.rareSat.sat);
  expect(unit).toMatchObject({ catNumbers: [coin.cat.catNumber], inscriptionIds: [], uncommonSatBlocks: [block] });
  console.log(`[rare-sat] sat ${coin.rareSat.sat} on ${JSON.stringify(unit)}`);
  return { unit, sat: coin.rareSat.sat, block };
}

/** The information line for the rare sat that stays: whole on a phone, photographed at 1280 and 390 px, above `cta`. */
async function expectStays(page: Page, prefix: 'transfer' | 'accept-bid', block: number, cta: ReturnType<Page['getByTestId']>): Promise<void> {
  const line = page.getByTestId(`${prefix}-landing-info-line`);
  await expect(line).toHaveText([keepNumbersOnOneLine(`The uncommon sat from block ${block} is not lost: it stays yours.`)]);
  await expectFitsPhone(page, line, 'the information line');
  await shotAroundCta(page, cta, `rare-sat-stays-${prefix}`, line);
}

test('transfer: a rare sat on the cat coin is named and ticked before it goes to a foreign address; to the own address it stays, told without a box', async () => {
  const { unit, sat, block } = await seedCatWithRareSat();
  const page = await context.newPage();
  await page.setViewportSize(DESKTOP);
  await openTransferFromCatPage(page, unit, wallet.ordinalsAddress);
  await expectNoConsent(page);
  await expectStays(page, 'transfer', block, page.getByTestId('transfer-cta'));

  const recipient = bitcoindAddress('bech32m');
  await page.getByTestId('transfer-recipient-input').fill(recipient);
  await tickConsent(page, { statements: [keepNumbersOnOneLine(`I know that the uncommon sat from block ${block} goes to the recipient (${recipient}).`)], fullIds: [] });
  await expect(page.getByTestId('transfer-landing-info')).toHaveCount(0);
  await shotAroundCta(page, page.getByTestId('transfer-cta'), 'rare-sat-leaves-transfer', page.getByTestId('transfer-consent'));

  const knownBefore = new Set(context.pages());
  await page.getByTestId('transfer-cta').click();
  await approveCat21WalletSignPopup({
    context,
    knownPages: knownBefore,
    assetStatement: givesAwayStatement({ names: walletAssetNames(unit), valueSats: unit.value, to: recipient }),
  });
  const txid = await transferTxid(page);
  await expectWholeCoinAt(txid, unit, recipient);
  expect((await getStockOrdSatPlace(sat)).satpoint).toBe(`${txid}:0:${RARE_AT}`);
  await page.close();
});

test('accept: a rare sat on the cat coin is named and ticked before it goes to the buyer; behind a smaller output 0 it stays, told without a box', async () => {
  const { unit, sat, block } = await seedCatWithRareSat();

  // The buyer takes 546 sats of the coin; the rare sat behind them falls into the seller's payment.
  const smaller = await openAccept((await bitcoindBid(unit, 546)).bid, unit);
  await expect(smaller.getByTestId('accept-bid-sign-cta')).toBeEnabled();
  await expectStays(smaller, 'accept-bid', block, smaller.getByTestId('accept-bid-sign-cta'));
  await expect(smaller.getByTestId('accept-bid-consent')).toHaveCount(0);
  await expect(smaller.getByTestId('accept-bid-error')).toHaveCount(0);
  await smaller.close();

  const { bid, buyerReceive } = await bitcoindBid(unit);
  const page = await openAccept(bid, unit);
  const cta = page.getByTestId('accept-bid-sign-cta');
  const statement = page.getByTestId('accept-bid-consent-statement');
  await expect(statement).toHaveText([keepNumbersOnOneLine(`I know that the uncommon sat from block ${block} goes to the buyer (${buyerReceive}).`)]);
  await expectFitsPhone(page, statement, 'the box statement');
  await expect(page.getByTestId('accept-bid-landing-info')).toHaveCount(0);
  await expect(cta).toBeDisabled();
  await shotAroundCta(page, cta, 'rare-sat-leaves-accept-bid', page.getByTestId('accept-bid-consent'));
  await page.getByTestId('accept-bid-consent-box').check();
  await expect(cta).toBeEnabled();

  const knownBefore = new Set(context.pages());
  await cta.click();
  await approveCat21WalletSignPopup({
    context,
    knownPages: knownBefore,
    assetStatement: givesAwayStatement({ names: walletAssetNames(unit), valueSats: unit.value, to: buyerReceive, paidSats: BID_PRICE_SATS + unit.value }),
  });
  const txid = await successTxid(page, 'accept-bid');
  await expectWholeCoinAt(txid, unit, buyerReceive);
  expect((await getStockOrdSatPlace(sat)).satpoint).toBe(`${txid}:0:${RARE_AT}`);
  await page.close();
});
