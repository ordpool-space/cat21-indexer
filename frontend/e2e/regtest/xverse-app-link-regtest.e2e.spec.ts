/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, ordpool-electrs, cat21-ord (E2E_ORD_HOST_PORT), ord-stock
 *         (E2E_ORD_STOCK_HOST_PORT), cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord)
 * Faked:  the Xverse app -> createXverseAppWallet (ordpool-sdk/e2e): the provider the app puts into its browser, signing for
 *         real with regtest keys of the test. The app itself is not here, so whether it takes the link is not shown.
 *         /api/v1/fees/precise -> fees-electrs-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static)
 * Proves: on a phone, "Open in Xverse" carries the page's own address, character for character; that address, opened where
 *         the Xverse provider is, connects, and a transfer, a mint and a bid made there are in a block with the cat where
 *         it belongs; a declined connect or signature reads as declined, nothing is sent until the second try, and that
 *         one goes through
 */
import { test, expect, Browser, BrowserContext, Page } from '@playwright/test';
import {
  createXverseAppWallet,
  fundCommonSats,
  getTx,
  installContextErrorGuard,
  launchOfflineBrowser,
  openInXverseApp,
  phoneContextOptions,
  regtestServiceUrls,
  regtestWallet,
  rpc,
} from 'ordpool-sdk/e2e';

import { confirmed, waitForBackendCat } from './lib/consent-transfer';
import { seedListedCat } from './lib/seed-coins';

const { app: FRONTEND_URL, ord: CAT21_ORD_URL } = regtestServiceUrls();
type Device = 'android' | 'iphone';
const DECLINED = 'The signature was declined in the wallet. Nothing was sent.';
type AppWallet = ReturnType<typeof createXverseAppWallet>;

let browser: Browser;
/** Every context of the running test with its guard, also the ones the SDK's helper opens. */
const opened: BrowserContext[] = [];
const guards: ReturnType<typeof installContextErrorGuard>[] = [];
/** The transactions the page handed to the node, by their raw hex. */
const sent: string[] = [];

test.beforeAll(async () => {
  browser = await launchOfflineBrowser({ name: 'xverse-app-link' });
  // Before a context has its first page: the guard only sees pages opened after it.
  browser.on('context', (context) => {
    opened.push(context);
    guards.push(installContextErrorGuard(context));
  });
});
test.beforeEach(() => { sent.length = 0; });
test.afterEach(async () => {
  for (const context of opened.splice(0)) await context.close();
  const found = guards.splice(0).flatMap((guard) => {
    try { guard.assertClean(); return []; } catch (error) { return [(error as Error).message]; }
  });
  expect(found, 'browser errors, one entry per phone context').toEqual([]);
});
test.afterAll(async () => { await browser?.close(); });

const newAddress = (type: 'bech32' | 'bech32m') => rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', type).trim();

function linkTo(path: string, params: Record<string, string> = {}): string {
  const url = new URL(path, FRONTEND_URL);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.toString();
}

/** Opens `url` in a phone's own browser, follows "Open in Xverse" and connects there. */
async function connectedInXverse(url: string, wallet: AppWallet, device: Device, declineFirst = false): Promise<Page> {
  const ownBrowser = await browser.newContext(phoneContextOptions(device));
  const start = await ownBrowser.newPage();
  await start.goto(url, { waitUntil: 'domcontentloaded' });
  await start.getByTestId('wallet-connect-form-btn').click();

  const { page, context } = await openInXverseApp(start.getByTestId('wallet-open-xverse'), { browser, wallet, expectedUrl: url, device });
  const guard = guards.at(-1)!;
  context.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/tx') sent.push(request.postData() ?? '');
  });
  expect(page.url()).toBe(url);
  await page.getByTestId('wallet-connect-form-btn').click();
  if (declineFirst) {
    guard.expectBrowserError(/^\[console\.error\] \[Connect\] Error during address request cancel$/, 'the test declines the connect; sats-connect logs it');
    wallet.decline('connect');
    await page.getByTestId('wallet-pick-xverse').click();
    await expect(page.getByTestId('wallet-connect-error')).toHaveText('You declined the connection in your wallet.');
  }
  await page.getByTestId('wallet-pick-xverse').click();
  await expect(page.getByTestId('wallet-connected-btn')).toBeVisible();
  return page;
}

/** Declines the signature once: the page says so and has sent nothing. The next press is approved. */
async function pressDeclinedThenApproved(page: Page, wallet: AppWallet, cta: string, error: string): Promise<void> {
  const button = page.getByTestId(cta);
  await expect(button).toBeEnabled();
  wallet.decline('transaction');
  await button.click();
  await expect(page.getByTestId(error)).toHaveText(DECLINED);
  expect(sent).toEqual([]);
  await expect(button).toBeEnabled();
  await button.click();
}

async function setFeeRate(page: Page): Promise<void> {
  const rate = page.getByTestId('fees-picker-manual-input');
  await rate.fill('5');
  await rate.press('Tab');
}

async function txidIn(page: Page, successTestId: string): Promise<string> {
  const card = page.getByTestId(successTestId);
  await expect(card).toBeVisible();
  const href = await card.locator('a[href*="/tx/"]').first().getAttribute('href');
  return /\/tx\/([0-9a-f]{64})/.exec(href ?? '')![1];
}

/** Owner, value and cats of a coin, by cat21-ord. */
async function coinAt(txid: string, vout: number): Promise<{ address: string; value: number; cats: string[] }> {
  const res = await fetch(`${CAT21_ORD_URL}/output/${txid}:${vout}`, { headers: { Accept: 'application/json' } });
  expect(res.status).toBe(200);
  const { address, value, cats } = await res.json() as { address: string; value: number; cats: string[] };
  return { address, value, cats };
}

for (const device of ['android', 'iphone'] as const) {
  test(`transfer (${device}): the link's cat goes to the recipient`, async () => {
    const wallet = createXverseAppWallet();
    const cat = await seedListedCat({ ordinalsAddress: wallet.ordinalsAddress, valueSats: 9_000 });
    await fundCommonSats(wallet.paymentAddress, 0.0004);
    await waitForBackendCat(cat.catNumber);
    const recipient = newAddress('bech32m');

    const page = await connectedInXverse(
      linkTo('/dashboard/transfer', { catNumber: String(cat.catNumber), catTxid: cat.txid, catVout: String(cat.vout) }), wallet, device,
    );
    await expect(page.getByTestId('transfer-cat-from-url')).toContainText(new RegExp(`Cat\\s#${cat.catNumber}, at`));
    await page.getByTestId('transfer-recipient-input').fill(recipient);
    await setFeeRate(page);
    await pressDeclinedThenApproved(page, wallet, 'transfer-cta', 'transfer-error');

    const txid = await txidIn(page, 'transfer-success');
    expect(sent).toHaveLength(1);
    await confirmed(txid);
    // The transfer's own nLockTime=21 mints a second cat onto the same sat.
    const coin = await coinAt(txid, 0);
    expect({ address: coin.address, value: coin.value }).toEqual({ address: recipient, value: 9_000 });
    expect(coin.cats).toContain(`${cat.txid}i0`);
  });
}

test('mint (android): the new cat is at the wallet\'s ordinals address', async () => {
  const wallet = createXverseAppWallet();
  await fundCommonSats(wallet.paymentAddress, 0.0004);

  const page = await connectedInXverse(linkTo('/dashboard/mint'), wallet, 'android', true);
  // One coin is signed through sats-connect's signTransaction, which logs a decline.
  guards.at(-1)!.expectBrowserError(/^\[console\.error\] \[Connect\] Error during sign transaction request cancel$/, 'the test declines the mint signature; sats-connect logs it');
  await setFeeRate(page);
  await pressDeclinedThenApproved(page, wallet, 'mint-btn', 'mint-error');

  const txid = await txidIn(page, 'mint-success');
  expect(sent).toHaveLength(1);
  await confirmed(txid);
  expect((await getTx(txid)).locktime).toBe(21);
  expect(await coinAt(txid, 0)).toEqual({ address: wallet.ordinalsAddress, value: 546, cats: [`${txid}i0`] });
});

test('bid (iphone): the seller of the link is paid and the cat comes to the wallet', async () => {
  const wallet = createXverseAppWallet();
  const owner = newAddress('bech32');
  const payTo = newAddress('bech32');
  const cat = await seedListedCat({ ordinalsAddress: owner, valueSats: 9_000 });
  await fundCommonSats(wallet.paymentAddress, 0.00045);
  await waitForBackendCat(cat.catNumber);

  const page = await connectedInXverse(linkTo('/dashboard/trade/make', {
    catNumber: String(cat.catNumber), askPrice: '12000', fromAsk: '1', payTo, catTxid: cat.txid, catVout: String(cat.vout),
  }), wallet, 'iphone');
  await expect(page.getByTestId('place-bid-resolved')).toBeVisible();
  await expect(page.getByTestId('place-bid-price-input')).toHaveValue(/^12\s?000$/);
  await expect(page.getByTestId('place-bid-seller-payment-input')).toHaveValue(payTo);
  await setFeeRate(page);
  await pressDeclinedThenApproved(page, wallet, 'place-bid-cta', 'place-bid-error');
  await expect(page.getByTestId('place-bid-success')).toBeVisible();
  // A bid is handed to the seller, never to the node.
  expect(sent).toEqual([]);
  await page.getByTestId('place-bid-raw-bid-summary').click();
  const bid = (await page.getByTestId('place-bid-artifact-textarea').inputValue()).trim();

  // The seller, whose keys bitcoind holds, signs input 0 and sends.
  const signed = JSON.parse(rpc(
    `-rpcwallet=${regtestWallet()}`, '-named', 'walletprocesspsbt', `psbt=${bid}`, 'sign=true', 'finalize=true',
  )) as { psbt: string; hex?: string; complete: boolean };
  expect(signed.complete).toBe(true);
  const hex = signed.hex ?? (JSON.parse(rpc('finalizepsbt', signed.psbt)) as { hex: string }).hex;
  const txid = rpc('sendrawtransaction', hex).trim();
  await confirmed(txid);
  const coin = await coinAt(txid, 0);
  expect({ address: coin.address, value: coin.value }).toEqual({ address: wallet.ordinalsAddress, value: 9_000 });
  expect(coin.cats).toContain(`${cat.txid}i0`);
  const paid = (await coinAt(txid, 1));
  expect({ address: paid.address, value: paid.value }).toEqual({ address: payTo, value: 21_000 });
});
