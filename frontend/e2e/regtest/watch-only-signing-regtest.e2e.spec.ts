/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, rbitcoin, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord); the person's own wallet is a bitcoind descriptor wallet
 * Faked:
 *         /api/v1/fees/precise -> fees-esplora-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real rbitcoin.
 * Proves: a watch-only wallet mints, sends, bids and accepts a bid with the file it downloaded, signed elsewhere and uploaded
 *         again; the unsigned file and a signed file of another transaction are named, and nothing is sent with them;
 *         an unconfirmed mint stands in "My cats" until the cat does, and one the node never got is sent again unchanged
 */
import { test, expect, BrowserContext, Locator, Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  fundCommonSats,
  installContextErrorGuard,
  launchWalletContext,
  mineBlocks,
  regtestServiceUrls,
  regtestWallet,
  rpc,
  waitForTxConfirmed,
} from 'ordpool-sdk/e2e';
import { waitForBackendCat } from './lib/consent-transfer';
import { seedListedCat } from './lib/seed-coins';

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;
const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
// The page needs no extension here; every browser of a lane launches through
// launchWalletContext, which keeps it off the network.
const EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const RESULTS_DIR = path.resolve(__dirname, '../../test-results');

const NOT_SIGNED = 'This PSBT is not signed yet. Sign it in your wallet, then upload or paste the signed one.';
const DIFFERENT = 'This is a different transaction than the one you exported. Upload or paste the one you just signed.';

let context: BrowserContext;
let browserErrorGuard: ReturnType<typeof installContextErrorGuard>;

/** A wallet outside the browser: bitcoind holds the keys, the page gets the account's public key. */
interface OwnWallet {
  name: string;
  /** Account key (BIP-86), as a person copies it out of their wallet. */
  accountKey: string;
  /** Receive addresses 0 and 1. */
  addresses: [string, string];
}

let wallets = 0;
function ownWallet(): OwnWallet {
  const name = `own-wallet-${Date.now()}-${wallets++}`;
  rpc('createwallet', name);
  const { descriptors } = JSON.parse(rpc(`-rpcwallet=${name}`, 'listdescriptors')) as { descriptors: Array<{ desc: string; internal?: boolean }> };
  const receive = descriptors.find((d) => d.desc.startsWith('tr(') && !d.internal);
  const accountKey = receive?.desc.match(/\](tpub[1-9A-HJ-NP-Za-km-z]+)\/0\/\*/)?.[1];
  if (!accountKey) throw new Error(`no taproot receive descriptor in ${name}: ${JSON.stringify(descriptors)}`);
  const next = () => rpc(`-rpcwallet=${name}`, 'getnewaddress', '', 'bech32m').trim();
  return { name, accountKey, addresses: [next(), next()] };
}

/**
 * How the wallet hands its signature back: as a signature field of the PSBT
 * (BIP-174 Signer), or already as the final witness (BIP-174 Finalizer).
 */
type Handover = 'signed' | 'finalized';

/** Sign what the page exported, outside the browser: every input of this wallet, nothing sent. */
function signFile(wallet: OwnWallet, file: Buffer, handover: Handover): Buffer {
  const { psbt } = JSON.parse(
    rpc(`-rpcwallet=${wallet.name}`, '-named', 'walletprocesspsbt', `psbt=${file.toString('base64')}`, 'sign=true', `finalize=${handover === 'finalized'}`),
  ) as { psbt: string };
  return Buffer.from(psbt, 'base64');
}

async function connect(page: Page, wallet: OwnWallet): Promise<void> {
  await page.getByTestId('wallet-connect-btn').first().click();
  await page.getByTestId('wallet-pick-xpub').click();
  await page.getByLabel('Account extended public key').fill(wallet.accountKey);
  await page.getByTestId('xpub-connect-submit').click();
  // A tpub does not say its script type, so the page asks for it.
  await page.getByTestId('xpub-scripttype').selectOption('p2tr');
  await page.getByTestId('xpub-connect-submit').click();
  await expect(page.getByTestId('wallet-connected-btn')).toBeVisible();
}

async function useFeeRate(page: Page, rate: string): Promise<void> {
  const input = page.getByTestId('fees-picker-manual-input');
  await input.fill(rate);
  await input.press('Tab');
}

/** What the page tried to send: every POST of a transaction, on every page of the context. */
let sent: string[] = [];

const upload = (win: Locator, name: string, buffer: Buffer) =>
  win.getByTestId('psbt-file').setInputFiles({ name, mimeType: 'application/octet-stream', buffer });

async function downloadFrom(page: Page, win: Locator): Promise<Buffer> {
  const [download] = await Promise.all([page.waitForEvent('download'), win.getByTestId('psbt-download').click()]);
  expect(download.suggestedFilename()).toBe('cat21-unsigned.psbt');
  const file = fs.readFileSync((await download.path())!);
  // BIP-174's magic: the binary form wallets import.
  expect(file.subarray(0, 5).toString('hex')).toBe('70736274ff');
  return file;
}

/** A signed transaction of this wallet that is not the one the page exported. */
function anotherSignedFile(wallet: OwnWallet): Buffer {
  const { psbt } = JSON.parse(
    rpc(`-rpcwallet=${wallet.name}`, 'walletcreatefundedpsbt', '[]', JSON.stringify([{ [wallet.addresses[0]]: 0.0001 }]), '0', JSON.stringify({ fee_rate: 1 })),
  ) as { psbt: string };
  return signFile(wallet, Buffer.from(psbt, 'base64'), 'signed');
}

/**
 * The signing window from open to closed: take the file, bring back the
 * unsigned one and one of another transaction (named, button off, nothing
 * sent), then the signed one.
 */
async function signInOwnWallet(page: Page, wallet: OwnWallet, action: string, label: string, handover: Handover = 'signed'): Promise<void> {
  const win = page.getByTestId('psbt-export-bridge').locator('xpath=ancestor::ngb-modal-window');
  await expect(win).toBeVisible();
  const submit = win.getByTestId('psbt-submit');
  await expect(submit).toHaveText(label);
  await expect(submit).toBeDisabled();
  const before = sent.length;

  const unsigned = await downloadFrom(page, win);
  await upload(win, 'cat21-unsigned.psbt', unsigned);
  await expect(win.getByTestId('psbt-problem')).toHaveText(NOT_SIGNED);
  await expect(submit).toBeDisabled();
  await page.screenshot({ path: path.join(RESULTS_DIR, `watch-only-${action}-not-signed.png`) });

  await upload(win, 'older-export.psbt', anotherSignedFile(wallet));
  await expect(win.getByTestId('psbt-problem')).toHaveText(DIFFERENT);
  await expect(submit).toBeDisabled();
  expect(sent).toHaveLength(before);

  await upload(win, `cat21-${action}-signed.psbt`, signFile(wallet, unsigned, handover));
  await expect(win.getByTestId('psbt-signed-file')).toHaveText(`✓ Signedcat21-${action}-signed.psbt`);
  await expect(win.getByTestId('psbt-problem')).toHaveCount(0);
  await page.screenshot({ path: path.join(RESULTS_DIR, `watch-only-${action}-signed.png`) });
  expect(sent).toHaveLength(before);
  await submit.click();
  await expect(win).toHaveCount(0);
}

async function sentTxid(success: Locator): Promise<string> {
  await expect(success).toBeVisible();
  const href = await success.locator('a[href*="/tx/"]').first().getAttribute('href');
  const txid = href?.match(/\/tx\/([0-9a-f]{64})/)?.[1];
  if (!txid) throw new Error(`no transaction link in the success panel: ${href}`);
  return txid;
}

interface RawTx { locktime: number; vin: Array<{ txid: string; vout: number }>; vout: Array<{ value: number; scriptPubKey: { address?: string } }> }
async function confirmed(txid: string): Promise<RawTx> {
  mineBlocks(1);
  await waitForTxConfirmed(txid);
  return JSON.parse(rpc('getrawtransaction', txid, '2')) as RawTx;
}
const output = (tx: RawTx, i: number) => ({ sats: Math.round(tx.vout[i].value * 1e8), address: tx.vout[i].scriptPubKey.address });

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(EXT_PATH, 'manifest.json'))) throw new Error(`CAT-21 wallet extension not unpacked at ${EXT_PATH}.`);
  context = await launchWalletContext({ wallet: 'cat21wallet', extensionPath: EXT_PATH });
  browserErrorGuard = installContextErrorGuard(context);
  context.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/tx') sent.push(r.postData() ?? '');
  });
});

let page: Page;
test.beforeEach(async () => {
  sent = [];
  page = await context.newPage();
});

test.afterEach(async () => {
  // The next person starts without the wallet this one connected.
  await page.evaluate(() => localStorage.clear());
  await page.close();
  browserErrorGuard.assertClean();
});

test.afterAll(async () => { await context?.close(); });

test('mint: the uploaded signed file is sent, and the cat is minted', async () => {
  const own = ownWallet();
  await fundCommonSats(own.addresses[0], 0.00045);
  await page.goto(`${FRONTEND_URL}/dashboard/mint`, { waitUntil: 'domcontentloaded' });
  await connect(page, own);
  await useFeeRate(page, '1');
  await expect(page.getByTestId('mint-btn')).toBeEnabled();
  await page.getByTestId('mint-btn').click();
  await signInOwnWallet(page, own, 'mint', 'Send transaction');

  const txid = await sentTxid(page.getByTestId('mint-success'));
  expect(sent).toHaveLength(1);
  const tx = await confirmed(txid);
  // The mint definition, not a builder detail.
  expect(tx.locktime).toBe(21);
  expect(output(tx, 0)).toEqual({ sats: 546, address: own.addresses[0] });
});

/** From the header to "My cats", as a person walks. */
async function openMyCats(): Promise<Locator> {
  await page.getByTestId('wallet-connected-btn').click();
  await page.getByRole('link', { name: 'Open dashboard →' }).click();
  await page.getByTestId('dashboard-card-my-cats').click();
  await expect(page.getByTestId('my-cats-heading')).toBeVisible();
  return page.getByTestId('pending-cats-item');
}

test('a mint on its way stands on top of "My cats" until a block has it, then the cat takes its place', async () => {
  const own = ownWallet();
  await fundCommonSats(own.addresses[0], 0.00045);
  // The page asks the node every 30 seconds; its clock is moved on below instead of waiting for that.
  await page.clock.install();
  await page.goto(`${FRONTEND_URL}/dashboard/mint`, { waitUntil: 'domcontentloaded' });
  await connect(page, own);
  await useFeeRate(page, '1');
  await expect(page.getByTestId('mint-btn')).toBeEnabled();
  await page.getByTestId('mint-btn').click();
  await signInOwnWallet(page, own, 'mint', 'Send transaction');
  await expect(page.getByTestId('mint-waiting-cat')).toBeVisible();
  const txid = await sentTxid(page.getByTestId('mint-success'));

  const rows = await openMyCats();
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-txid', txid);
  await expect(rows.getByTestId('pending-cats-state')).toHaveText('Waiting for a block');
  await expect(page.getByTestId('my-cats-count')).toHaveText('You hold 0 cats');
  await page.screenshot({ path: path.join(RESULTS_DIR, 'on-their-way-waiting.png') });

  // Nothing is asked between the block and the moment every index has read it.
  await page.clock.pauseAt(Date.now() + 1_000);
  await confirmed(txid);
  await expect.poll(async () => (await fetch(`${BACKEND_URL}/api/tx/${txid}`)).status).toBe(200);
  await page.clock.runFor(31_000);
  await page.clock.resume();
  await expect(page.getByTestId('my-cats-count')).toHaveText('You hold 1 cats');
  await expect(page.locator('[data-testid^="gallery-link-cat-"]')).toHaveCount(1);
  await expect(rows).toHaveCount(0);
});

test('a mint that never reached the node is sent again from "My cats": the same transaction, no second signature', async () => {
  const own = ownWallet();
  await fundCommonSats(own.addresses[0], 0.00045);
  browserErrorGuard.expectBrowserError(/Failed to load resource: net::ERR_FAILED/, 'the spec aborts the first POST /api/tx');
  browserErrorGuard.expectBrowserError(/Failed to load resource: the server responded with a status of 404/, 'the node is asked for the mint it never got');
  await page.route('**/api/tx', (route) => (route.request().method() === 'POST' ? route.abort() : route.continue()));
  await page.goto(`${FRONTEND_URL}/dashboard/mint`, { waitUntil: 'domcontentloaded' });
  await connect(page, own);
  await useFeeRate(page, '1');
  await expect(page.getByTestId('mint-btn')).toBeEnabled();
  await page.getByTestId('mint-btn').click();
  await signInOwnWallet(page, own, 'mint', 'Send transaction');
  await expect(page.getByTestId('unsure-send')).toBeVisible();
  await expect(page.getByTestId('open-send'), 'the form says it, so the page does not say it again').toHaveCount(0);
  expect(sent).toHaveLength(1);
  await page.unroute('**/api/tx');

  const rows = await openMyCats();
  const note = page.getByTestId('open-send');
  await expect(note).toHaveCount(1);
  await expect(note.getByTestId('open-send-link')).toHaveAttribute('title', (await rows.getAttribute('data-txid'))!);
  await expect(note.getByTestId('open-send-address').getByRole('link')).toHaveAttribute('title', own.addresses[0]);
  await page.screenshot({ path: path.join(RESULTS_DIR, 'open-send-other-view.png') });
  await note.getByTestId('open-send-close').click();
  await expect(note).toHaveCount(0);

  await expect(rows.getByTestId('pending-cats-state')).toHaveText('Not found');
  await page.screenshot({ path: path.join(RESULTS_DIR, 'on-their-way-not-found.png') });
  expect(sent).toHaveLength(1);
  await rows.getByTestId('pending-cats-resend').click();
  await expect(rows.getByTestId('pending-cats-state')).toHaveText('Waiting for a block');
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]);

  const tx = await confirmed((await rows.getAttribute('data-txid'))!);
  expect(tx.locktime).toBe(21);
  expect(output(tx, 0)).toEqual({ sats: 546, address: own.addresses[0] });
});

test('transfer: the signed transaction spends the coin the page shows, to the typed address, at its size', async () => {
  const own = ownWallet();
  await fundCommonSats(own.addresses[0], 0.00045);
  const otherCat = await seedListedCat({ ordinalsAddress: own.addresses[1], valueSats: 8_000 });
  const cat = await seedListedCat({ ordinalsAddress: own.addresses[1], valueSats: 9_000 });
  expect(otherCat.catNumber).not.toBe(cat.catNumber);
  const recipient = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();

  await waitForBackendCat(cat.catNumber);
  await page.goto(`${FRONTEND_URL}/dashboard/transfer?catNumber=${cat.catNumber}&catTxid=${cat.txid}&catVout=${cat.vout}`, { waitUntil: 'domcontentloaded' });
  await connect(page, own);
  const shown = page.getByTestId('transfer-cat-from-url');
  await expect(shown).toContainText(`#${cat.catNumber}, at`);
  await expect.poll(() => page.getByTestId('transfer-cat-image').evaluate((img: HTMLImageElement) => img.naturalWidth), 'the picture of the cat').toBeGreaterThan(0);
  const shownCoin = await shown.getByRole('link').getAttribute('title');
  await page.getByTestId('transfer-recipient-input').fill(recipient);
  await useFeeRate(page, '1');
  const send = page.locator('button[data-testid="transfer-cta"]');
  await expect(send).toBeEnabled();
  await send.click();
  await signInOwnWallet(page, own, 'transfer', 'Send transaction');

  const txid = await sentTxid(page.getByTestId('transfer-success'));
  expect(sent).toHaveLength(1);
  const tx = await confirmed(txid);
  expect(`${tx.vin[0].txid}:${tx.vin[0].vout}`).toBe(shownCoin);
  expect(tx.vin[0]).toMatchObject({ txid: cat.txid, vout: cat.vout });
  expect(output(tx, 0)).toEqual({ sats: 9_000, address: recipient });
});

test('transfer: a link whose number is not on its coin is refused, and nothing is sent', async () => {
  const own = ownWallet();
  const otherCat = await seedListedCat({ ordinalsAddress: own.addresses[1], valueSats: 8_000 });
  const cat = await seedListedCat({ ordinalsAddress: own.addresses[1], valueSats: 9_000 });
  await waitForBackendCat(otherCat.catNumber);
  await page.goto(`${FRONTEND_URL}/dashboard/transfer?catNumber=${otherCat.catNumber}&catTxid=${cat.txid}&catVout=${cat.vout}`, { waitUntil: 'domcontentloaded' });
  await connect(page, own);
  await expect(page.getByTestId('transfer-cat-url-other-cat')).toContainText('but that cat is not on');
  await expect(page.locator('button[data-testid="transfer-cta"]')).toBeDisabled();
  expect(sent).toHaveLength(0);
});

test('transfer: a link to a transaction nobody sent, the page says the wallet does not hold the cat, and sends nothing', async () => {
  const own = ownWallet();
  const cat = await seedListedCat({ ordinalsAddress: own.addresses[1], valueSats: 9_000 });
  await waitForBackendCat(cat.catNumber);
  browserErrorGuard.expectBrowserError(/Failed to load resource: the server responded with a status of 404/, 'the page asks rbitcoin for a transaction nobody sent');
  await page.goto(`${FRONTEND_URL}/dashboard/transfer?catNumber=${cat.catNumber}&catTxid=${'ff'.repeat(32)}&catVout=0`, { waitUntil: 'domcontentloaded' });
  await connect(page, own);
  await expect(page.getByTestId('transfer-cat-url-notfound')).toContainText('Your wallet does not hold the cat at');
  await expect(page.getByTestId('transfer-cat-url-failed')).toHaveCount(0);
  await expect(page.locator('button[data-testid="transfer-cta"]')).toBeDisabled();
  expect(sent).toHaveLength(0);
});

for (const handover of ['signed', 'finalized'] as const) {
  test(`bid and accept: the bid is built from one uploaded file, and settled with the other (seller's wallet returns it ${handover})`, async () => {
    const PRICE = 12_000;
    const CAT_SATS = 9_000;
    const buyer = ownWallet();
    const seller = ownWallet();
    await fundCommonSats(buyer.addresses[0], 0.00045);
    await fundCommonSats(seller.addresses[0], 0.0002);
    const cat = await seedListedCat({ ordinalsAddress: seller.addresses[1], valueSats: CAT_SATS });
    await expect.poll(
      async () => (await fetch(`${BACKEND_URL}/api/cat/${cat.catNumber}`)).status,
      { message: `backend never served /api/cat/${cat.catNumber}` },
    ).toBe(200);

    await page.goto(`${FRONTEND_URL}/dashboard/trade/make`, { waitUntil: 'domcontentloaded' });
    await connect(page, buyer);
    await page.getByTestId('place-bid-cat-number-input').fill(String(cat.catNumber));
    await page.getByTestId('place-bid-lookup-cta').click();
    await expect(page.getByTestId('place-bid-resolved')).toBeVisible();
    await page.getByTestId('place-bid-seller-payment-input').fill(seller.addresses[0]);
    await page.getByTestId('place-bid-price-input').fill(String(PRICE));
    await useFeeRate(page, '1');
    const bid = page.locator('button[data-testid="place-bid-cta"]');
    await expect(bid).toBeEnabled();
    await bid.click();
    await signInOwnWallet(page, buyer, 'bid', 'Build the bid');
    await expect(page.getByTestId('place-bid-success')).toBeVisible();
    // A bid is only built: the seller sends the transaction.
    expect(sent).toHaveLength(0);
    await page.getByTestId('place-bid-raw-bid-summary').click();
    const bidPsbt = (await page.getByTestId('place-bid-artifact-textarea').inputValue()).trim();

    await page.evaluate(() => localStorage.clear());
    const accept = new URL(`${FRONTEND_URL}/dashboard/trade/accept`);
    accept.searchParams.set('bid', bidPsbt);
    accept.searchParams.set('catTxid', cat.txid);
    accept.searchParams.set('catVout', String(cat.vout));
    await page.goto(accept.toString(), { waitUntil: 'domcontentloaded' });
    await connect(page, seller);
    await expect(page.getByTestId('accept-bid-cat-from-url')).toBeVisible();
    const sign = page.getByTestId('accept-bid-sign-cta');
    await expect(sign).toBeEnabled();
    await sign.click();
    await signInOwnWallet(page, seller, `accept-${handover}`, 'Send transaction', handover);

    const txid = await sentTxid(page.getByTestId('accept-bid-success'));
    expect(sent).toHaveLength(1);
    const tx = await confirmed(txid);
    expect(tx.vin[0]).toMatchObject({ txid: cat.txid, vout: cat.vout });
    // The cat keeps its size; the seller gets the bid plus the sats the cat sat on.
    expect(output(tx, 0)).toEqual({ sats: CAT_SATS, address: buyer.addresses[0] });
    expect(output(tx, 1)).toEqual({ sats: PRICE + CAT_SATS, address: seller.addresses[0] });
  });
}
