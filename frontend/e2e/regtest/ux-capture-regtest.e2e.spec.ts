/**
 * @test-kind e2e
 * Real:   built frontend (E2E_APP_PORT), bitcoind regtest, rbitcoin, cat21-ord (E2E_ORD_HOST_PORT), ord-stock (E2E_ORD_STOCK_HOST_PORT),
 *         cat21-indexer backend (E2E_APP_BACKEND_PORT, synced from cat21-ord), cat21-wallet (.crx), Unisat 1.7.15 (.crx)
 * Faked:  /api/v1/fees/precise -> fees-esplora-stub on E2E_FEES_STUB_PORT (ordpool-sdk/e2e/regtest; static
 *         DEFAULT_FEES written in the stub, not captured). Every other /api/* path is proxied to the real rbitcoin.
 *         cat21-wallet's vendor backends -> installLeatherOfflineRoutes, its cat21-ord reads -> installCat21WalletOrdRoutes;
 *         Unisat's wallet API -> installUnisatOfflineRoutes (ordpool-sdk/e2e, captured).
 *         page route on POST /api/tx -> 400 for the three refused-broadcast states.
 * Proves: nothing about design. It drives every form state of mint, transfer, place-bid and accept, asserts each
 *         state through its test-id, and takes the screenshots the UX review compares before and after a change.
 */
/* eslint-disable no-console */
import { test, expect, BrowserContext, Locator, Page } from '@playwright/test';
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
  approvalGate,
  approveCat21WalletConnectPopup,
  approveCat21WalletSignPopup,
  clickApprovalAndRequireClose,
  closeCat21WalletPage,
  fundCommonSats,
  installCat21WalletOrdRoutes,
  installCat21WalletApiRoutes,
  installLeatherOfflineRoutes,
  installUnisatOfflineRoutes,
  launchWalletContext,
  mineBlocks,
  onboardCat21Wallet,
  onboardUnisat,
  regtestServiceUrls,
  regtestWallet,
  rpc,
  SeededListedCat,
  waitForApprovalPopup,
  waitForEsploraSync,
  waitForOrdStockSync,
  waitForOrdSync,
  getStockOrdOutput,
  getUtxos,
} from 'ordpool-sdk/e2e';
import { serveRate } from './lib/serve-rate';
import { expectAbove, expectSameLine } from './lib/above';
import { connectUnisat, openWithUnisat } from './lib/unisat-connect';
import { measuredTextContrast } from './lib/measured-text-contrast';
import { AlignmentReport, measureDialogAlignment, measureFormAlignment, measurePaidFrom } from './lib/form-alignment';
import { openCoinList } from './lib/open-coin-list';
import { measureCodeSizes } from './lib/code-size';
import { seedDirtyCoin, seedListedCat, seedRuneCoin } from './lib/seed-coins';
import { givesAwayStatement, walletAssetNames } from './lib/wallet-statement';

/**
 * E2E (regtest): the UX capture lane.
 *
 * Every screenshot is named `<screen>-<state>-<width>.png` (plus `-full` for
 * the whole page), the scheme of the ux-round6 review folder, so the images of
 * two runs compare file by file. Each state is reached through the app and
 * asserted by its test-id before it is photographed; a state the lane does not
 * reach fails its test.
 *
 * The order follows what the chain allows. One payment address serves both
 * wallets: cat21-wallet and Unisat derive their payment address from the same
 * test mnemonic. So the lane takes the no-funds states first, then seeds only
 * inscribed coins (Unisat's one-address states: the mint's information line,
 * the transfer and place-bid blocks; then cat21-wallet's asset-notice on the
 * same dirty-only pool), then funds a clean coin for the
 * happy path, the refused broadcasts and the successes. The tests share that
 * chain state, so they run serially.
 */

const FRONTEND_URL = regtestServiceUrls().app;
const BACKEND_URL = regtestServiceUrls().appBackend;
const MINT_PATH = '/dashboard/mint';
const TRANSFER_PATH = '/dashboard/transfer';
const PLACE_BID_PATH = '/dashboard/trade/make';
const ACCEPT_PATH = '/dashboard/trade/accept';

const SDK_E2E_DIR = path.resolve(__dirname, '../../node_modules/ordpool-sdk/e2e');
const CAT21WALLET_EXT_PATH = process.env.CAT21WALLET_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/cat21wallet');
const UNISAT_EXT_PATH = process.env.UNISAT_EXT_PATH ?? path.join(SDK_E2E_DIR, 'extensions/unisat');
const CAPTURE_DIR = path.resolve(__dirname, '../../test-results/ux-capture');

/** sat/vB typed into every fee picker, so each page prices against one rate. */
const FEE_RATE = 5;
const CAT_VALUE_SATS = 546;
const BID_PRICE_SATS = 1_000;

/**
 * The inscribed coins of the dirty-only phase, largest first, each inscription
 * on its coin's first sat: Unisat's transfer and place-bid blocks each name the
 * coin seeded for them, because best-fit takes the smallest covering coin.
 */
const DIRTY_MINT_SATS = 20_000;
const DIRTY_TRANSFER_SATS = 12_000;
const DIRTY_BID_SATS = 6_000;

/**
 * The fee bar's tiers for the whole lane: the widest real rates, decimals
 * included (FORM-CONCEPT 3a73317), so the bar is measured at the width real
 * mempool rates give it, not at regtest's whole numbers. Set on the fee stub
 * (fees-esplora-stub `POST /admin/fees`); every form still prices at FEE_RATE.
 */
const WIDEST_REAL_FEES = { economyFee: 0.12, hourFee: 8.76, halfHourFee: 10.12, fastestFee: 12.34 };

/**
 * A BTC/USD rate far above any real one, set on the fee stub's
 * /api/v1/prices for the whole lane (POST /admin/prices; the stub's default
 * is a captured ordpool.space answer). It makes every fiat amount in the
 * ledger as wide as it can get, "($11 921.34)" for the change of the clean
 * coin, so the 320 to 390 px checks measure the widest case
 * (FORM-CONCEPT cb61a73), not a convenient one.
 */
const WIDE_USD_RATE = 6_000_000;

/** The clean coin of the happy path: covers every action at FEE_RATE several times. */
const CLEAN_FUNDING_BTC = 0.002;

const VIEWPORTS = [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
] as const;

let context: BrowserContext;
let paymentAddress = '';
let ordinalsAddress = '';
/** A cat on cat21-wallet's ordinals address: the transfer subject. */
let ownCat: SeededListedCat | undefined;
/** A cat on cat21-wallet's ordinals address: the accept subject. */
let acceptCat: SeededListedCat | undefined;
/** A cat on a bitcoind address: the place-bid target. */
let foreignCat: SeededListedCat | undefined;
let sellerPaymentAddress = '';

test.describe.configure({ mode: 'serial' });

/**
 * The page fits the phone width: nothing scrolls sideways. On failure the
 * message names the elements whose right edge passes the viewport, deepest
 * first, so the cause is in the report and not only in a picture.
 */
async function expectNoSidewaysScroll(page: Page, name: string, width: number): Promise<void> {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    const width = doc.clientWidth;
    const offenders = [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > width + 0.5)
      .filter((el) => ![...el.children].some((c) => c.getBoundingClientRect().right > width + 0.5))
      .slice(0, 8)
      .map((el) => {
        const id = el.getAttribute('data-testid');
        const cls = el.getAttribute('class');
        return `<${el.tagName.toLowerCase()}${id ? ` data-testid="${id}"` : ''}${cls ? ` class="${cls}"` : ''}> right=${Math.round(el.getBoundingClientRect().right)}`;
      });
    return { scrollWidth: doc.scrollWidth, clientWidth: width, offenders };
  });
  // Soft: the lane keeps photographing the remaining states and the test still
  // fails at its end, so one run reports every state that scrolls sideways.
  expect.soft(
    overflow.scrollWidth,
    `${name} at ${width} px scrolls sideways (scrollWidth ${overflow.scrollWidth} > clientWidth ${overflow.clientWidth}): ${overflow.offenders.join('; ')}`,
  ).toBeLessThanOrEqual(overflow.clientWidth);
}

/**
 * The form (or the connect dialog) keeps one left edge, one right edge and the
 * two gap tokens (HQ FORM-CONCEPT.md "One family, one kit"). Soft, like the
 * sideways-scroll check, so one run reports every state that is off the line.
 */
/**
 * The ledger's "Paid from" row (FORM-CONCEPT "One left edge", ca79d38): one
 * line at 1280, 470 and 469 px; at 390, 385, 360 and 320 px the outpoint and "Change" move under the
 * label as one unit, so two lines, and one more where "Change" moves under
 * the outpoint (c91a8e4). At every width "Change" ends on the column's right
 * edge. Nothing to check while the ledger is closed.
 */
const PAID_FROM_LINES: Record<number, number> = { 1280: 1, 470: 1, 469: 1, 390: 2, 385: 2, 360: 2, 320: 2 };

/**
 * Lines of outpoint and "Change" where FORM-CONCEPT c91a8e4 fixes them: side
 * by side on a desktop and at 390, "Change" under the outpoint at 320. The
 * widths between follow the fit check in expectPaidFrom.
 */
const COIN_LINES: Record<number, number> = { 1280: 1, 390: 1, 320: 2 };

/**
 * Phone widths checked for overflow and alignment, not photographed (FORM-CONCEPT 8c90564):
 * 470 and 469 on either side of the fee bar's two-row threshold, then 385, 360 and 320.
 */
const NARROW_WIDTHS = [470, 469, 385, 360, 320] as const;

async function expectPaidFrom(page: Page, name: string, width: number): Promise<void> {
  const m = await measurePaidFrom(page);
  if (!m) return;
  expect.soft(m.lines, `${name} at ${width} px: "Paid from" takes ${m.lines} lines`).toBe(PAID_FROM_LINES[width] + (m.unitFits ? 0 : 1));
  // "Change" moves under the outpoint exactly when the two do not fit side by side.
  expect.soft(m.coinLines, `${name} at ${width} px: outpoint and "Change" take ${m.coinLines} lines, the unit ${m.unitFits ? 'fits' : 'does not fit'}`).toBe(m.unitFits ? 1 : 2);
  expect.soft(m.changeBelow, `${name} at ${width} px: "Change" ${m.changeBelow ? 'is' : 'is not'} under the outpoint`).toBe(!m.unitFits);
  if (COIN_LINES[width] !== undefined) {
    expect.soft(m.coinLines, `${name} at ${width} px: outpoint and "Change" lines`).toBe(COIN_LINES[width]);
  }
  expect.soft(m.outpointLines, `${name} at ${width} px: the outpoint breaks inside`).toBe(1);
  expect.soft(Math.abs(m.changeRight - m.columnRight), `${name} at ${width} px: "Change" ends at ${m.changeRight}, the column at ${m.columnRight}`).toBeLessThanOrEqual(0.5);
  if (m.changeBelow) {
    expect.soft(Math.abs(m.outpointRight - m.columnRight), `${name} at ${width} px: the outpoint ends at ${m.outpointRight}, the column at ${m.columnRight}`).toBeLessThanOrEqual(0.5);
  }
  expect.soft(m.rowRight - m.columnRight, `${name} at ${width} px: "Paid from" reaches ${m.rowRight}, past the column at ${m.columnRight}`).toBeLessThanOrEqual(0.5);
}

async function expectAligned(page: Page, name: string, width: number, kind: 'form' | 'dialog'): Promise<void> {
  const report: AlignmentReport = kind === 'form' ? await measureFormAlignment(page) : await measureDialogAlignment(page);
  expect.soft(report.measured, `${name} at ${width} px: the alignment check measured too few pieces to mean anything`).toBeGreaterThanOrEqual(8);
  expect.soft(
    report.mismatches,
    `${name} at ${width} px is off the line: ${report.mismatches.map((m) => `${m.what} is ${m.actual}, expected ${m.expected}`).join('; ')}`,
  ).toEqual([]);
}

/**
 * Identifiers and the "Paid from" label never break inside (HQ FORM-CONCEPT.md
 * "How a screen is accepted": every identifier on one line). Counts the lines
 * the text itself occupies, so a block element that wraps is seen too.
 */
async function expectWholeIdentifiers(page: Page, name: string, width: number): Promise<void> {
  const broken = await page.evaluate(() => {
    const lineCount = (el: Element): number => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
    };
    const wrapped = [...document.querySelectorAll('.c21-form .short-id, .c21-form .cost-paid-from-label')]
      .filter((el) => el.getClientRects().length > 0 && lineCount(el) > 1)
      .map((el) => `"${(el.textContent ?? '').trim()}"`);

    // A number and its unit or word never part (FORM-CONCEPT b23bc2b):
    // "<n> sat", "<n> vB", "block <n>", "Cat #<n>", wherever they sit in a
    // text node of the form, SDK strings and the page's own alike.
    const UNIT = /\d(?:[\d\s\u00a0]*\d)?[\s\u00a0](?:sat|vB)\b|block[\s\u00a0]\d+|Cat[\s\u00a0]#\d+/g;
    const form = document.querySelector('.c21-form');
    const walker = form ? document.createTreeWalker(form, NodeFilter.SHOW_TEXT) : null;
    for (let node = walker?.nextNode(); node; node = walker?.nextNode()) {
      const text = node.textContent ?? '';
      for (const m of text.matchAll(UNIT)) {
        const range = document.createRange();
        range.setStart(node, m.index ?? 0);
        range.setEnd(node, (m.index ?? 0) + m[0].length);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0);
        if (rects.length > 0 && new Set(rects.map((r) => Math.round(r.top))).size > 1) wrapped.push(`"${m[0]}"`);
      }
    }
    return wrapped;
  });
  expect.soft(broken, `${name} at ${width} px breaks inside: ${broken.join(', ')}`).toEqual([]);
}

/**
 * Every identifier in code takes the size of the text around it (HQ
 * FORM-CONCEPT b2689c3): the "Paid from" outpoint, the asset lines, the
 * accept page's cat outpoint, the connected address.
 */
async function expectCodeAtTextSize(page: Page, name: string, width: number): Promise<void> {
  const { mismatches } = await measureCodeSizes(page);
  expect.soft(mismatches, `${name} at ${width} px sets code off its line's size: ${mismatches.join('; ')}`).toEqual([]);
}

/**
 * The open cost ledger with its "Paid from" row, photographed on its own at
 * 390 and 320 px: at 320 "Change" moves under the outpoint (FORM-CONCEPT
 * c91a8e4). Nothing to photograph while the ledger is closed or shows no coin.
 */
async function captureLedger(page: Page, name: string, width: number): Promise<void> {
  const ledger = page.locator('.c21-form details[open]:has(.cost-paid-from)');
  if ((await ledger.count()) !== 1) return;
  // Its width is measured with the dollars in it, the widest case.
  await expect(ledger).toContainText('$');
  // A few pixels around the ledger: its amounts end on the column's edge, and
  // a crop at the element's box makes their last glyph look cut off.
  const pad = 4;
  await ledger.scrollIntoViewIfNeeded();
  const b = await ledger.boundingBox();
  if (!b) throw new Error(`${name}: the open ledger has no box at ${width} px`);
  await page.screenshot({
    path: path.join(CAPTURE_DIR, `${name}-ledger-${width}.png`),
    clip: { x: Math.max(0, b.x - pad), y: Math.max(0, b.y - pad), width: Math.min(width, b.x + b.width + pad) - Math.max(0, b.x - pad), height: b.height + 2 * pad },
  });
}

/**
 * Photograph the current state at both widths: the viewport scrolled to
 * `focus`, and the whole page when `full`. At 390 px it first asserts that
 * nothing scrolls sideways; with `align` it checks the form's or the dialog's
 * alignment at each width. Restores the desktop width.
 */
async function capture(page: Page, name: string, opts: { focus?: Locator; full?: boolean; align?: 'form' | 'dialog' } = {}): Promise<void> {
  fs.mkdirSync(CAPTURE_DIR, { recursive: true });
  for (const vp of VIEWPORTS) {
    await page.setViewportSize(vp);
    // A phone draws its scrollbar over the page, so the layout gets the full
    // 390 px; the desktop browser this lane runs in reserves a classic one.
    // Hidden at 390, the layout, the checks and both pictures share one width
    // (a full-page picture otherwise crops a 390 px layout to 375).
    await page.evaluate((phone) => {
      document.documentElement.style.scrollbarWidth = phone ? 'none' : '';
    }, vp.width === 390);
    if (vp.width === 390) await expectNoSidewaysScroll(page, name, 390);
    if (opts.align) await expectAligned(page, name, vp.width, opts.align);
    if (opts.align === 'form') await expectWholeIdentifiers(page, name, vp.width);
    if (opts.align === 'form') await expectPaidFrom(page, name, vp.width);
    await expectCodeAtTextSize(page, name, vp.width);
    if (opts.focus) await opts.focus.scrollIntoViewIfNeeded();
    else await page.evaluate(() => window.scrollTo(0, 0));
    // The resting state: no element keeps the focus the lane's own typing left.
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await page.screenshot({ path: path.join(CAPTURE_DIR, `${name}-${vp.width}.png`) });
    if (opts.full) await page.screenshot({ path: path.join(CAPTURE_DIR, `${name}-${vp.width}-full.png`), fullPage: true });
    if (vp.width === 390) await captureLedger(page, name, vp.width);
  }
  // The narrow phones: checked, not photographed. The scrollbar stays hidden
  // from the 390 px pass, so the layout gets the full width.
  for (const width of NARROW_WIDTHS) {
    await page.setViewportSize({ width, height: 844 });
    await expectNoSidewaysScroll(page, name, width);
    if (opts.align) await expectAligned(page, name, width, opts.align);
    if (opts.align === 'form') await expectPaidFrom(page, name, width);
    if (width === 320) await captureLedger(page, name, width);
  }
  await page.setViewportSize(VIEWPORTS[0]);
  await page.evaluate(() => {
    document.documentElement.style.scrollbarWidth = '';
  });
}

async function setFeeRate(page: Page): Promise<void> {
  const manualInput = page.getByTestId('fees-picker-manual-input');
  await expect(manualInput).toBeVisible();
  await manualInput.fill(String(FEE_RATE));
  await manualInput.press('Tab');
}

async function waitForBackendCat(catNumber: number): Promise<void> {
  await expect.poll(
    async () => (await fetch(`${BACKEND_URL}/api/cat/${catNumber}`)).status,
    { message: `backend never served /api/cat/${catNumber}` },
  ).toBe(200);
}

/**
 * The mint button reads on the ground it sits on, and its two states differ by
 * fill, not only by fading (HQ FAMILY_UX "A status label must read on the
 * ground it sits on"). Returns the measured contrast and the painted fill.
 */
async function mintButtonLook(page: Page): Promise<{ contrast: number; background: string }> {
  const contrast = await measuredTextContrast(page, '[data-testid="mint-btn"]');
  const background = await page.getByTestId('mint-btn').evaluate((el) => getComputedStyle(el).backgroundColor);
  return { contrast, background };
}
let disabledMintButton: { contrast: number; background: string } | null = null;

/** Mine one block and wait until rbitcoin and both ords have it, so every coin scans. */
async function settleChain(): Promise<void> {
  const tip = mineBlocks(1);
  await waitForEsploraSync(tip);
  await waitForOrdSync(tip);
  await waitForOrdStockSync(tip);
}

/** The SDK's `describeTxFailure` sentences the error lines show. */
const FEE_REFUSAL_SENTENCE =
  'The fee rate is below what Bitcoin nodes accept right now. Nothing was sent. Raise the fee rate and try again.';
const WALLET_DECLINED_SENTENCE = 'The signature was declined in the wallet. Nothing was sent.';

/**
 * Refuse every POST /api/tx on `page` with a 400, as a node rejecting the
 * transaction would. The node answers when the returned function is called, so
 * a spec can look at the page while the transaction is being sent.
 */
async function refuseBroadcast(page: Page): Promise<() => void> {
  let nodeAnswers: () => void = () => undefined;
  const answer = new Promise<void>((resolve) => { nodeAnswers = resolve; });
  await page.route('**/api/tx', async (route) => {
    if (route.request().method() === 'POST') {
      await answer;
      await route.fulfill({
        status: 400,
        contentType: 'text/plain',
        headers: { 'access-control-allow-origin': '*' },
        // What rbitcoin answers when Core v30.2 refuses on fee; the page turns
        // it into the SDK's plain sentence (FEE_REFUSAL_SENTENCE).
        body: 'sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met, 100 < 141"}',
      });
      return;
    }
    await route.continue();
  });
  return nodeAnswers;
}

/** Signed, and the node has not answered: the page offers no cancel and still holds, saying so when a link is clicked. */
async function expectHeldWhileSending(page: Page, cta: Locator): Promise<void> {
  const at = page.url();
  const line = page.getByTestId('wallet-asked');
  await expect(line).toHaveText('Signed. Sending now, please wait.');
  await expect(cta).toHaveText('Sending…');
  await page.getByTestId('brand-home').click();
  await expect(line).toHaveAttribute('role', 'alert');
  await expect(line).toBeInViewport({ ratio: 1 });
  expect(page.url()).toBe(at);
}

/**
 * Click `cta` and sign in cat21-wallet; the wallet's own popup is photographed as `<name>-wallet.png`.
 * `assetStatement` is the sentence beside the box the wallet wants ticked when a cat leaves.
 */
async function signWithCat21Wallet(page: Page, cta: Locator, opts: { name?: string; assetStatement?: string } = {}): Promise<void> {
  const { name, assetStatement } = opts;
  const knownBeforeSign = new Set(context.pages());
  await cta.click();
  await approveCat21WalletSignPopup({
    context,
    knownPages: knownBeforeSign,
    screenshot: name
      ? async (p) => {
          fs.mkdirSync(CAPTURE_DIR, { recursive: true });
          await p.screenshot({ path: path.join(CAPTURE_DIR, `${name}-wallet.png`) });
        }
      : undefined,
    assetStatement,
  });
}

/** Click `cta` and deny the cat21-wallet sign popup; `whileAsked` runs on the page while the popup is open. */
async function denyWithCat21Wallet(page: Page, cta: Locator, whileAsked?: () => Promise<void>): Promise<void> {
  const knownBeforeSign = new Set(context.pages());
  await cta.click();
  const deny = (p: Page) => p.getByRole('button', { name: /^(deny|cancel|reject)$/i }).first();
  const popup = await waitForApprovalPopup({
    context,
    knownPages: knownBeforeSign,
    isApproval: approvalGate({ url: /^chrome-extension:\/\//, control: deny }),
  });
  await whileAsked?.();
  await clickApprovalAndRequireClose(deny(popup), popup, { label: 'Cat21 Wallet sign popup (deny)' });
}

async function openMint(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  await setFeeRate(page);
  return page;
}

async function openTransfer(cat: SeededListedCat): Promise<Page> {
  const url = new URL(`${FRONTEND_URL}${TRANSFER_PATH}`);
  await waitForBackendCat(cat.catNumber);
  url.searchParams.set('catNumber', String(cat.catNumber));
  url.searchParams.set('catTxid', cat.txid);
  url.searchParams.set('catVout', String(cat.vout));
  const page = await context.newPage();
  await page.goto(url.toString(), { waitUntil: 'domcontentloaded' });
  const recipient = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
  const recipientInput = page.getByTestId('transfer-recipient-input');
  await expect(recipientInput).toBeVisible();
  await recipientInput.fill(recipient);
  await setFeeRate(page);
  return page;
}

async function openPlaceBid(): Promise<Page> {
  if (!foreignCat) throw new Error('foreignCat was not seeded');
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${PLACE_BID_PATH}`, { waitUntil: 'domcontentloaded' });
  const catInput = page.getByTestId('place-bid-cat-number-input');
  await expect(catInput).toBeVisible();
  await catInput.fill(String(foreignCat.catNumber));
  await page.getByTestId('place-bid-lookup-cta').click();
  await expect(page.getByTestId('place-bid-resolved')).toBeVisible();
  await page.getByTestId('place-bid-seller-payment-input').fill(sellerPaymentAddress);
  await page.getByTestId('place-bid-price-input').fill(String(BID_PRICE_SATS));
  await setFeeRate(page);
  return page;
}

/**
 * Open the cost line's ledger under `section`. "Paid from" ends with "Change"
 * on the same line, when the ledger names a coin.
 */
async function openCostDetails(page: Page, section: Locator): Promise<void> {
  await section.locator('.cost-summary').click();
  await expect(section.locator('.cost-rows')).toBeVisible();
  const paidFrom = section.getByTestId('cost-paid-from');
  if ((await paidFrom.count()) > 0) {
    await expectSameLine(page, paidFrom, section.getByTestId('cost-change-coin'), '"Change" sits on the "Paid from" line');
  }
}

test.beforeAll(async () => {
  for (const [label, ext] of [['cat21-wallet', CAT21WALLET_EXT_PATH], ['Unisat', UNISAT_EXT_PATH]] as const) {
    if (!fs.existsSync(path.join(ext, 'manifest.json'))) throw new Error(`${label} extension not unpacked at ${ext}.`);
  }
  const feesStub = regtestServiceUrls().feesStub;
  const set = await fetch(`${feesStub}/admin/fees`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(WIDEST_REAL_FEES) });
  if (!set.ok) throw new Error(`fee stub refused POST /admin/fees: ${set.status}`);
  // Premise: the fee endpoint the app polls now answers these rates.
  const served = (await (await fetch(`${feesStub}/api/v1/fees/precise`)).json()) as Record<string, number>;
  for (const [key, rate] of Object.entries(WIDEST_REAL_FEES)) {
    if (served[key] !== rate) throw new Error(`fee stub serves ${key}=${served[key]}, expected ${rate}`);
  }
  await serveRate({ USD: WIDE_USD_RATE });

  const tip = Number(rpc('getblockcount').trim());
  if (tip < 101) throw new Error(`regtest tip is ${tip} (<101). The consumer bootstrap should have matured coinbase.`);

  context = await launchWalletContext({ wallet: 'cat21wallet', extensionPath: CAT21WALLET_EXT_PATH });
  await installLeatherOfflineRoutes(context);
  await installCat21WalletOrdRoutes(context);
  await installCat21WalletApiRoutes(context, { backendUrl: regtestServiceUrls().feesStub });
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const primer = await context.newPage();
  await onboardCat21Wallet(primer, worker.url().split('/')[2]);
  await closeCat21WalletPage(primer);
});

test.afterAll(async () => {
  await context?.close();
  await fetch(`${regtestServiceUrls().feesStub}/admin/fees/reset`, { method: 'POST' });
  await serveRate();
});

test('no wallet: mint, transfer, place-bid and accept show their inputs and "Connect a wallet" in the button slot', async () => {
  const page = await context.newPage();
  for (const [screen, route, testid, hasFeeRate] of [
    ['mint', MINT_PATH, 'mint-cta', true],
    ['transfer', TRANSFER_PATH, 'transfer-cta', true],
    ['place-bid', PLACE_BID_PATH, 'place-bid-cta', true],
    ['accept', ACCEPT_PATH, 'accept-bid-cta', false],
  ] as const) {
    await page.goto(`${FRONTEND_URL}${route}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId(testid).getByTestId('wallet-connect-form-btn')).toHaveText('Connect a wallet');
    await expect(page.getByTestId('wallet-connected-btn')).toHaveCount(0);
    if (hasFeeRate) await expect(page.getByTestId('fees-picker-manual-input')).toBeVisible();
    await capture(page, `${screen}-no-wallet`, { align: 'form' });
  }
  await page.close();
});

test('connect: the wallet dialog, then cat21-wallet connected with no funds', async () => {
  const page = await context.newPage();
  await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('mint-cta')).toBeVisible();
  // The header button, measured at both widths before and after connecting:
  // one frame, one height (FAMILY_UX, the header button on all three sites).
  const headerHeights = async (testid: string): Promise<number[]> => {
    const heights: number[] = [];
    for (const vp of VIEWPORTS) {
      await page.setViewportSize(vp);
      const box = await page.getByTestId(testid).boundingBox();
      heights.push(box ? Math.round(box.height * 10) / 10 : -1);
    }
    await page.setViewportSize(VIEWPORTS[0]);
    return heights;
  };
  const disconnectedHeights = await headerHeights('wallet-connect-btn');
  const knownBeforeConnect = new Set(context.pages());
  // The form's own "Connect a wallet" opens the same dialog as the header's Connect.
  await page.getByTestId('mint-cta').getByTestId('wallet-connect-form-btn').click();
  const pick = page.getByTestId('wallet-pick-cat21wallet').first();
  await expect(pick).toBeVisible();
  await capture(page, 'wallet-connect-dialog-open', { align: 'dialog' });
  await pick.click();
  await approveCat21WalletConnectPopup(context, knownBeforeConnect);
  await expect(page.getByTestId('mint-cta')).toBeHidden();

  const connectedBtn = page.getByTestId('wallet-connected-btn');
  await expect(connectedBtn.locator('img.wallet-button-logo')).toBeVisible();
  await expect(connectedBtn).toContainText('CAT-21 wallet');
  expect(
    await headerHeights('wallet-connected-btn'),
    'the header button is one height connected and not connected, at 1280 and 390 px',
  ).toEqual(disconnectedHeights);
  await capture(page, 'header-connected');
  await connectedBtn.click();
  const payEl = page.getByTestId('wallet-payment-address-full');
  await expect(payEl).toHaveText(/^bcrt1q/);
  paymentAddress = ((await payEl.textContent()) ?? '').trim();
  const ordEl = page.getByTestId('wallet-ordinals-address-full');
  await expect(ordEl).toHaveText(/^bcrt1p/);
  ordinalsAddress = ((await ordEl.textContent()) ?? '').trim();
  await connectedBtn.click();
  console.log(`[ux-capture] payment=${paymentAddress} ordinals=${ordinalsAddress}`);
  await page.close();

  // The premise of every no-funds state: nothing at the payment address yet.
  const held = JSON.parse(rpc('scantxoutset', 'start', `["addr(${paymentAddress})"]`)) as { unspents: unknown[] };
  expect(held.unspents, 'the payment address must start empty on a fresh stack').toEqual([]);

  ownCat = await seedListedCat({ ordinalsAddress, valueSats: CAT_VALUE_SATS });
  acceptCat = await seedListedCat({ ordinalsAddress, valueSats: CAT_VALUE_SATS });
  const foreignOrdinals = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
  sellerPaymentAddress = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32').trim();
  foreignCat = await seedListedCat({ ordinalsAddress: foreignOrdinals, valueSats: CAT_VALUE_SATS });
  await waitForBackendCat(foreignCat.catNumber);
});

test('too little balance: mint, transfer and place-bid', async () => {
  if (!ownCat) throw new Error('ownCat was not seeded');
  const mint = await openMint();
  await expect(mint.getByTestId('mint-no-utxos')).toBeVisible();
  await expect(mint.getByTestId('mint-btn')).toBeDisabled();
  disabledMintButton = await mintButtonLook(mint);
  expect(disabledMintButton.contrast, `disabled mint button contrast ${disabledMintButton.contrast.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  await capture(mint, 'mint-insufficient-funds', { focus: mint.getByTestId('mint-no-utxos') });
  await mint.close();

  const transfer = await openTransfer(ownCat);
  await expect(transfer.getByTestId('transfer-insufficient')).toBeVisible();
  await capture(transfer, 'transfer-insufficient-funds', { focus: transfer.getByTestId('transfer-insufficient'), full: true });
  await transfer.close();

  const bid = await openPlaceBid();
  await expect(bid.getByTestId('place-bid-insufficient')).toBeVisible();
  await capture(bid, 'place-bid-insufficient-funds', { focus: bid.getByTestId('place-bid-insufficient'), full: true });
  await bid.close();
});

test('one-address wallet (Unisat): the mint informs, transfer and place-bid blocked, picker open', async () => {
  if (!foreignCat) throw new Error('foreignCat was not seeded');
  const workingDir = path.resolve(CAPTURE_DIR, `../unisat-user-data-dir-${process.pid}-${Date.now()}`);
  fs.mkdirSync(workingDir, { recursive: true });
  const unisat = await launchWalletContext({ wallet: 'unisat', extensionPath: UNISAT_EXT_PATH, userDataDir: workingDir });
  try {
    await installUnisatOfflineRoutes(unisat);
    let [worker] = unisat.serviceWorkers();
    if (!worker) worker = await unisat.waitForEvent('serviceworker');
    const primer = await unisat.newPage();
    await onboardUnisat(primer, worker.url().split('/')[2]);
    await primer.close();

    const page = await unisat.newPage();
    await page.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('mint-cta')).toBeVisible();
    const address = await connectUnisat(unisat, page);
    expect(address, 'Unisat and cat21-wallet share the payment address of the test mnemonic').toBe(paymentAddress);

    const unisatCat = await seedListedCat({ ordinalsAddress: address, valueSats: CAT_VALUE_SATS });
    await waitForBackendCat(unisatCat.catNumber);
    for (const valueSats of [DIRTY_MINT_SATS, DIRTY_TRANSFER_SATS, DIRTY_BID_SATS]) {
      await seedDirtyCoin({ asset: 'inscription', address, valueSats });
    }

    // Mint: each coin's inscription sits on its first sat, where the new cat
    // goes, and stays in output 0 at the wallet's own address, so the mint is
    // used with the SDK's information line (wording pinned in the funding-guard
    // one-address lane), no block.
    await openWithUnisat(unisat, page, `${FRONTEND_URL}${MINT_PATH}`);
    await setFeeRate(page);
    const mintInfo = page.getByTestId('mint-landing-info');
    await expect(mintInfo).toBeVisible();
    await expect(page.getByTestId('mint-btn')).toBeEnabled();
    await expect(page.getByTestId('mint-funding-expert-required')).toHaveCount(0);
    await capture(page, 'mint-one-address-landing-info', { focus: mintInfo, full: true });

    const cells: { screen: string; url: string; prepare?: (p: Page) => Promise<void>; cta: string; section: string }[] = [
      {
        screen: 'transfer',
        url: `${FRONTEND_URL}${TRANSFER_PATH}?catNumber=${unisatCat.catNumber}&catTxid=${unisatCat.txid}&catVout=${unisatCat.vout}`,
        prepare: async (p) => {
          const recipient = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
          await p.getByTestId('transfer-recipient-input').fill(recipient);
        },
        cta: 'transfer-cta',
        section: '[data-testid="transfer-funding-picker-section"]',
      },
      {
        screen: 'place-bid',
        url: `${FRONTEND_URL}${PLACE_BID_PATH}`,
        prepare: async (p) => {
          await p.getByTestId('place-bid-cat-number-input').fill(String(foreignCat?.catNumber));
          await p.getByTestId('place-bid-lookup-cta').click();
          await expect(p.getByTestId('place-bid-resolved')).toBeVisible();
          await p.getByTestId('place-bid-seller-payment-input').fill(sellerPaymentAddress);
          await p.getByTestId('place-bid-price-input').fill(String(BID_PRICE_SATS));
        },
        cta: 'place-bid-cta',
        section: '[data-testid="place-bid-funding-picker-section"]',
      },
    ];
    for (const cell of cells) {
      await openWithUnisat(unisat, page, cell.url);
      if (cell.prepare) await cell.prepare(page);
      await setFeeRate(page);
      const warning = page.getByTestId(`${cell.screen}-funding-expert-required`);
      await expect(warning).toBeVisible();
      await expect(warning).toHaveAttribute('data-cause', 'named-assets');
      await expect(page.getByTestId(cell.cta)).toBeDisabled();
      await capture(page, `${cell.screen}-expert-required`, { focus: warning, full: true });
      const list = page.locator(cell.section).getByTestId('utxo-picker-list');
      await expect(list).toBeVisible();
      await capture(page, `${cell.screen}-expert-required-picker-open`, { focus: list });
    }
  } finally {
    await unisat.close();
  }
});

test('only inscribed coins cover (cat21-wallet): the mint informs, transfer and place-bid notice', async () => {
  if (!ownCat) throw new Error('ownCat was not seeded');
  // Mint: the inscription sits on the inscribed coin's first sat, where the
  // new cat goes, and stays the wallet's own under it, so the SDK tells it in
  // an info line, not a notice (the wording is pinned in the mint-assetnotice
  // and funding-guard lanes).
  const mint = await openMint();
  const mintInfo = mint.getByTestId('mint-landing-info');
  await expect(mintInfo).toBeVisible();
  await expect(mint.getByTestId('mint-btn')).toBeEnabled();
  // Visible without opening anything, and above the button it concerns.
  await expectAbove(mint, mintInfo, mint.getByTestId('mint-btn'), 'the landing info sits above the mint button');
  await capture(mint, 'mint-landing-info', { focus: mintInfo, full: true });
  await mint.close();

  const transfer = await openTransfer(ownCat);
  const transferNotice = transfer.getByTestId('transfer-asset-notice');
  await expect(transferNotice).toBeVisible();
  await expect(transfer.getByTestId('transfer-cta')).toBeEnabled();
  await capture(transfer, 'transfer-asset-notice', { focus: transferNotice, full: true });
  await transfer.close();

  const bid = await openPlaceBid();
  const bidNotice = bid.getByTestId('place-bid-asset-notice');
  await expect(bidNotice).toBeVisible();
  await expect(bid.getByTestId('place-bid-cta')).toBeEnabled();
  await capture(bid, 'place-bid-asset-notice', { focus: bidNotice, full: true });
  await bid.close();
});

test('clean coin: connected, picker open and summary on mint, transfer and place-bid', async () => {
  if (!ownCat) throw new Error('ownCat was not seeded');
  await fundCommonSats(paymentAddress, CLEAN_FUNDING_BTC);

  const mint = await openMint();
  await expect(mint.getByTestId('mint-found-funds')).toBeVisible();
  await expect(mint.getByTestId('mint-btn')).toBeEnabled();
  const enabledMintButton = await mintButtonLook(mint);
  expect(enabledMintButton.contrast, `enabled mint button contrast ${enabledMintButton.contrast.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  expect(disabledMintButton, 'the disabled mint button was measured in the too-little-balance cell').not.toBeNull();
  expect(enabledMintButton.background, 'enabled and disabled mint buttons differ by fill').not.toBe(disabledMintButton?.background);
  console.log(`[ux-capture] mint button: enabled ${enabledMintButton.contrast.toFixed(2)}:1 on ${enabledMintButton.background}, disabled ${disabledMintButton?.contrast.toFixed(2)}:1 on ${disabledMintButton?.background}`);
  await capture(mint, 'mint-connected-clean', { align: 'form' });
  await capture(mint, 'mint-summary', { focus: mint.getByTestId('mint-summary-section'), full: true });
  await openCostDetails(mint, mint.getByTestId('mint-summary-section'));
  await capture(mint, 'mint-details-open', { focus: mint.getByTestId('mint-summary-section'), align: 'form' });
  await openCoinList(mint, 'mint-expert');
  const mintList = mint.getByTestId('utxo-picker-list');
  await expect(mintList).toBeVisible();
  await capture(mint, 'mint-picker-open', { focus: mintList, full: true, align: 'form' });
  await mint.close();

  const transfer = await openTransfer(ownCat);
  await expect(transfer.getByTestId('transfer-cta')).toBeEnabled();
  await expect(transfer.getByTestId('transfer-summary-section')).toBeVisible();
  await capture(transfer, 'transfer-connected-clean', { align: 'form' });
  await capture(transfer, 'transfer-summary', { focus: transfer.getByTestId('transfer-summary-section'), full: true });
  await openCostDetails(transfer, transfer.getByTestId('transfer-summary-section'));
  await capture(transfer, 'transfer-details-open', { focus: transfer.getByTestId('transfer-summary-section'), align: 'form' });
  await openCoinList(transfer, 'transfer-coin-list');
  const transferList = transfer.getByTestId('utxo-picker-list');
  await expect(transferList).toBeVisible();
  await capture(transfer, 'transfer-picker-open', { focus: transferList, full: true, align: 'form' });
  await transfer.close();

  const bid = await openPlaceBid();
  await expect(bid.getByTestId('place-bid-cta')).toBeEnabled();
  await expect(bid.getByTestId('place-bid-summary-section')).toBeVisible();
  await capture(bid, 'place-bid-connected-clean', { align: 'form' });
  await capture(bid, 'place-bid-summary', { focus: bid.getByTestId('place-bid-summary-section'), full: true });
  await openCostDetails(bid, bid.getByTestId('place-bid-summary-section'));
  await capture(bid, 'place-bid-details-open', { focus: bid.getByTestId('place-bid-summary-section'), align: 'form' });
  await openCoinList(bid, 'place-bid-coin-list');
  const bidList = bid.getByTestId('utxo-picker-list');
  await expect(bidList).toBeVisible();
  await capture(bid, 'place-bid-picker-open', { focus: bidList, full: true, align: 'form' });
  await bid.close();
});

test('mint: sign denied, broadcast refused, success', async () => {
  const denied = await openMint();
  const deniedCta = denied.getByTestId('mint-btn');
  await expect(deniedCta).toBeEnabled();
  const asked = denied.getByTestId('wallet-asked');
  await denyWithCat21Wallet(denied, deniedCta, async () => {
    // A phone's width and little height, scrolled to the top: the sentence beside the button is out of sight.
    const full = denied.viewportSize();
    await denied.setViewportSize({ width: 390, height: 480 });
    await denied.evaluate(() => window.scrollTo(0, 0));
    await expect(asked).not.toBeInViewport();
    await denied.getByTestId('brand-home').click();
    // The link leads nowhere while the wallet is asked, and the page says why, in view and announced.
    await expect(asked).toBeInViewport({ ratio: 1 });
    await expect(asked).toHaveAttribute('role', 'alert');
    await expect(asked).toHaveText('Waiting for your wallet. To cancel, reject the request in your wallet.');
    expect(new URL(denied.url()).pathname).toBe(MINT_PATH);
    await capture(denied, 'mint-leave-while-asked', { focus: asked });
    if (full) await denied.setViewportSize(full);
  });
  await expect(asked).toHaveCount(0);
  await expect(denied.getByTestId('mint-error')).toBeVisible();
  // The wallet's own words, not a stringified object.
  await expect(denied.getByTestId('mint-error')).toHaveText(WALLET_DECLINED_SENTENCE);
  await capture(denied, 'mint-error-sign-denied', { focus: denied.getByTestId('mint-error') });
  await denied.close();

  const refused = await context.newPage();
  const nodeAnswers = await refuseBroadcast(refused);
  await refused.goto(`${FRONTEND_URL}${MINT_PATH}`, { waitUntil: 'domcontentloaded' });
  await setFeeRate(refused);
  const refusedCta = refused.getByTestId('mint-btn');
  await expect(refusedCta).toBeEnabled();
  await signWithCat21Wallet(refused, refusedCta);
  await expectHeldWhileSending(refused, refusedCta);
  nodeAnswers();
  await expect(refused.getByTestId('mint-error')).toHaveText(FEE_REFUSAL_SENTENCE);
  await capture(refused, 'mint-error-broadcast', { focus: refused.getByTestId('mint-error') });
  await refused.close();

  const mint = await openMint();
  const cta = mint.getByTestId('mint-btn');
  await expect(cta).toBeEnabled();
  await signWithCat21Wallet(mint, cta, { name: 'mint-sign-popup' });
  await expect(mint.getByTestId('mint-success')).toBeVisible();
  await capture(mint, 'mint-success');
  await mint.close();
  await settleChain();
});

/** What cat21-wallet wants ticked before `cat` leaves for `to`, sold for `priceSats` when given. */
const catLeaves = (cat: SeededListedCat, to: string, priceSats?: number): string => givesAwayStatement({
  names: walletAssetNames({ catNumbers: [cat.catNumber] }),
  valueSats: cat.value,
  to,
  paidSats: priceSats === undefined ? undefined : priceSats + cat.value,
  usdPerBtc: WIDE_USD_RATE,
});

test('transfer: broadcast refused, success', async () => {
  if (!ownCat) throw new Error('ownCat was not seeded');
  const refused = await context.newPage();
  const nodeAnswers = await refuseBroadcast(refused);
  const url = new URL(`${FRONTEND_URL}${TRANSFER_PATH}`);
  await waitForBackendCat(ownCat.catNumber);
  url.searchParams.set('catNumber', String(ownCat.catNumber));
  url.searchParams.set('catTxid', ownCat.txid);
  url.searchParams.set('catVout', String(ownCat.vout));
  await refused.goto(url.toString(), { waitUntil: 'domcontentloaded' });
  const recipient = rpc(`-rpcwallet=${regtestWallet()}`, 'getnewaddress', '', 'bech32m').trim();
  await refused.getByTestId('transfer-recipient-input').fill(recipient);
  await setFeeRate(refused);
  const refusedCta = refused.getByTestId('transfer-cta');
  await expect(refusedCta).toBeEnabled();
  await signWithCat21Wallet(refused, refusedCta, { assetStatement: catLeaves(ownCat, recipient) });
  await expectHeldWhileSending(refused, refusedCta);
  nodeAnswers();
  await expect(refused.getByTestId('transfer-error')).toHaveText(FEE_REFUSAL_SENTENCE);
  await capture(refused, 'transfer-error-broadcast', { focus: refused.getByTestId('transfer-error') });
  await refused.close();

  const transfer = await openTransfer(ownCat);
  const cta = transfer.getByTestId('transfer-cta');
  await expect(cta).toBeEnabled();
  await signWithCat21Wallet(transfer, cta, {
    name: 'transfer-sign-popup',
    assetStatement: catLeaves(ownCat, await transfer.getByTestId('transfer-recipient-input').inputValue()),
  });
  await expect(transfer.getByTestId('transfer-success')).toBeVisible();
  await capture(transfer, 'transfer-success');
  await transfer.close();
  await settleChain();
});

test('place-bid: sign denied, bid built', async () => {
  const denied = await openPlaceBid();
  const deniedCta = denied.getByTestId('place-bid-cta');
  await expect(deniedCta).toBeEnabled();
  await denyWithCat21Wallet(denied, deniedCta);
  await expect(denied.getByTestId('place-bid-error')).toBeVisible();
  // The wallet's own words, not a stringified object.
  await expect(denied.getByTestId('place-bid-error')).toHaveText(WALLET_DECLINED_SENTENCE);
  await capture(denied, 'place-bid-error-sign-denied', { focus: denied.getByTestId('place-bid-error') });
  await denied.close();

  const bid = await openPlaceBid();
  const cta = bid.getByTestId('place-bid-cta');
  await expect(cta).toBeEnabled();
  await signWithCat21Wallet(bid, cta, { name: 'place-bid-sign-popup' });
  await expect(bid.getByTestId('place-bid-success')).toBeVisible();
  await capture(bid, 'place-bid-success', { full: true });
  await bid.close();
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sdkCore: {
  buildCat21BidPsbt: (args: unknown) => { psbt: Uint8Array };
  Network: { Regtest: 'regtest' };
} = require('ordpool-sdk/core');

/** What the buyer in the accept test bids. */
const ACCEPTED_BID_SATS = 21_000;

/** A bid for `cat` from bitcoind's wallet, signed on the buyer side: what a buyer's link carries. */
async function buyerSignedBid(cat: SeededListedCat): Promise<{ bid: string; buyerReceive: string }> {
  const walletArg = `-rpcwallet=${regtestWallet()}`;
  const catTx = JSON.parse(rpc(walletArg, 'getrawtransaction', cat.txid, '2')) as {
    vout: { n: number; scriptPubKey: { hex: string } }[];
  };
  const catOut = catTx.vout.find((v) => v.n === cat.vout);
  if (!catOut) throw new Error(`cat tx ${cat.txid} has no vout ${cat.vout}`);

  const buyerPayment = rpc(walletArg, 'getnewaddress', '', 'bech32').trim();
  const fundTxid = rpc(walletArg, 'sendtoaddress', buyerPayment, '0.001').trim();
  await waitForEsploraSync(mineBlocks(1));
  const fundTx = JSON.parse(rpc(walletArg, 'getrawtransaction', fundTxid, '2')) as {
    vout: { n: number; value: number; scriptPubKey: { hex: string; address?: string } }[];
  };
  const buyerOut = fundTx.vout.find((v) => v.scriptPubKey.address === buyerPayment);
  if (!buyerOut) throw new Error(`funding tx ${fundTxid} pays nothing to ${buyerPayment}`);

  const buyerReceive = rpc(walletArg, 'getnewaddress', '', 'bech32m').trim();
  const built = sdkCore.buildCat21BidPsbt({
    network: sdkCore.Network.Regtest,
    sellerInput: { txid: cat.txid, vout: cat.vout, value: cat.value, scriptPubKey: Buffer.from(catOut.scriptPubKey.hex, 'hex') },
    buyerInputs: [{
      txid: fundTxid,
      vout: buyerOut.n,
      value: Math.round(buyerOut.value * 1e8),
      scriptPubKey: Buffer.from(buyerOut.scriptPubKey.hex, 'hex'),
    }],
    destinations: {
      buyerReceiveAddress: buyerReceive,
      sellerPaymentAddress: paymentAddress,
      buyerChangeAddress: rpc(walletArg, 'getnewaddress', '', 'bech32').trim(),
    },
    priceSats: ACCEPTED_BID_SATS,
    feeSats: 2_000,
  });
  const signed = JSON.parse(
    rpc(walletArg, '-named', 'walletprocesspsbt', `psbt=${Buffer.from(built.psbt).toString('base64')}`, 'sign=true', 'finalize=false'),
  ) as { psbt: string };
  return { bid: signed.psbt, buyerReceive };
}

test('accept: invalid bid, loaded, summary, broadcast refused, success', async () => {
  if (!acceptCat) throw new Error('acceptCat was not seeded');
  const invalid = await context.newPage();
  await invalid.goto(`${FRONTEND_URL}${ACCEPT_PATH}`, { waitUntil: 'domcontentloaded' });
  await expect(invalid.getByTestId('accept-bid-lede')).toHaveText('Someone wants to buy your cat. Check the price, sign, and your cat purrs for its new owner.');
  // Pasting is the fallback for a bid made with ord: open it first.
  await expect(invalid.getByTestId('accept-bid-how')).toBeVisible();
  await invalid.getByTestId('accept-bid-paste-summary').click();
  // ord's own flags (cat21-ord src/subcommand/wallet/offer/create.rs), in
  // lines short enough for the 320 px column.
  expect(await invalid.getByTestId('accept-bid-paste-command').textContent()).toBe(
    'ord wallet offer create \\\n  --inscription \\\n    <INSCRIPTION> \\\n  --amount <PRICE>sat \\\n  --fee-rate <FEE_RATE>',
  );
  await capture(invalid, 'accept-paste-fallback-open', { focus: invalid.getByTestId('accept-bid-paste-section') });
  const paste = invalid.getByTestId('accept-bid-paste-textarea');
  await expect(paste).toBeVisible();
  await paste.fill('this is not a bid');
  await expect(invalid.getByTestId('accept-bid-invalid')).toBeVisible();
  // The rejection box explains it; no second error line repeats it.
  await expect(invalid.getByTestId('accept-bid-error')).toHaveCount(0);
  await capture(invalid, 'accept-error-invalid-bid', { focus: invalid.getByTestId('accept-bid-invalid') });
  await invalid.close();

  const { bid, buyerReceive } = await buyerSignedBid(acceptCat);
  const assetStatement = catLeaves(acceptCat, buyerReceive, ACCEPTED_BID_SATS);
  const url = new URL(`${FRONTEND_URL}${ACCEPT_PATH}`);
  url.searchParams.set('bid', bid);
  url.searchParams.set('catTxid', acceptCat.txid);
  url.searchParams.set('catVout', String(acceptCat.vout));

  const refused = await context.newPage();
  const nodeAnswers = await refuseBroadcast(refused);
  await refused.goto(url.toString(), { waitUntil: 'domcontentloaded' });
  await expect(refused.getByTestId('accept-bid-cat-from-url')).toBeVisible();
  const refusedCta = refused.getByTestId('accept-bid-sign-cta');
  await expect(refusedCta).toBeEnabled();
  await capture(refused, 'accept-loaded', { align: 'form' });
  await capture(refused, 'accept-summary', { focus: refused.getByTestId('accept-bid-summary-section'), full: true });
  await openCostDetails(refused, refused.getByTestId('accept-bid-summary-section'));
  await capture(refused, 'accept-details-open', { focus: refused.getByTestId('accept-bid-summary-section'), align: 'form' });
  await signWithCat21Wallet(refused, refusedCta, { assetStatement });
  await expectHeldWhileSending(refused, refusedCta);
  nodeAnswers();
  await expect(refused.getByTestId('accept-bid-error')).toHaveText(FEE_REFUSAL_SENTENCE);
  await capture(refused, 'accept-error-broadcast', { focus: refused.getByTestId('accept-bid-error') });
  await refused.close();

  const accept = await context.newPage();
  await accept.goto(url.toString(), { waitUntil: 'domcontentloaded' });
  const cta = accept.getByTestId('accept-bid-sign-cta');
  await expect(cta).toBeEnabled();
  await signWithCat21Wallet(accept, cta, { name: 'accept-sign-popup', assetStatement });
  await expect(accept.getByTestId('accept-bid-success')).toBeVisible();
  await capture(accept, 'accept-success');
  await accept.close();
});

/**
 * Rune names that no card is wide enough for (FORM-CONCEPT 8e5971a): 26 letters
 * without a spacer, and 19 letters with a "•" between each, neither of which
 * gives the browser a break opportunity. The asset line breaks inside the name
 * (`overflow-wrap: anywhere`) instead of running past the column. Etched on
 * regtest, so the names, amounts and widths are the real ones.
 */
test('long rune names: the coin cards keep them inside the column at every width', async () => {
  let n = Date.now();
  let suffix = '';
  while (suffix.length < 8) { suffix = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[n % 26] + suffix; n = Math.floor(n / 26); }
  const plainName = `NARROWCARDRUNENAME${suffix}`;
  const spacedName = [...`MANYSPACERS${suffix}`].join('\u2022');
  expect(plainName.length, 'the longest rune name without spacers').toBe(26);

  const plain = await seedRuneCoin({ address: paymentAddress, runeName: plainName, valueSats: 3_000 });
  const spaced = await seedRuneCoin({ address: paymentAddress, runeName: spacedName, valueSats: 4_000 });
  await settleChain();
  // Premise from ord itself: each coin carries the whole premine of its rune.
  for (const coin of [plain, spaced]) {
    const entry = (await getStockOrdOutput(`${coin.txid}:${coin.vout}`)).runes?.[coin.runeName];
    expect(entry, `ord's /output for ${coin.txid}:${coin.vout} must carry ${coin.runeName}`).toEqual({ amount: 100000, divisibility: 2, symbol: '@' });
  }

  const mint = await openMint();
  const list = await openCoinList(mint, 'mint-expert');
  for (const coin of [plain, spaced]) {
    const card = list.getByTestId(`utxo-row-${coin.txid}-${coin.vout}`);
    await expect(card).toBeVisible();
    await expect(card.getByTestId('utxo-content-line').first()).toHaveText(`Rune ${coin.runeName} 1000\u00a0@`);
  }
  // Every width: no sideways scroll, each card on the column's edges (align),
  // and no asset line wider than its own box.
  await capture(mint, 'mint-long-rune-names', { focus: list.getByTestId(`utxo-row-${spaced.txid}-${spaced.vout}`), align: 'form' });
  for (const width of [390, 320]) {
    await mint.setViewportSize({ width, height: 844 });
    await mint.evaluate(() => { document.documentElement.style.scrollbarWidth = 'none'; });
    const overflowing = await mint.evaluate(() => [...document.querySelectorAll('[data-testid="utxo-content-line"]')]
      .filter((li) => li.scrollWidth > li.clientWidth + 0.5)
      .map((li) => `${(li.textContent ?? '').trim()} (${li.scrollWidth} > ${li.clientWidth})`));
    expect.soft(overflowing, `asset lines wider than their box at ${width} px`).toEqual([]);
  }
  await mint.close();
});

/**
 * "Leftover to the miners" as the one indented sub-row of the ledger
 * (FORM-CONCEPT afbbcac). The lane reads the fee with a change output (F1)
 * from the page's own ledger, sends a clean coin of exactly 546 + F1 sat, and
 * picks it: after F1 nothing is left for change, the SDK builds the mint
 * without a change output and reports what the fee pays over the rate, which
 * the ledger shows under the fee row. capture() checks the indent at every
 * width (measureFormAlignment: the sub-row label starts one small gap in).
 */
test('leftover to the miners: an indented sub-row under the network fee', async () => {
  const first = await openMint();
  await openCoinList(first, 'mint-expert');
  const feeCell = first.getByTestId('cost-ledger-sat').first();
  await expect(feeCell).toHaveText(/^\d[\d\u00a0]*\u00a0sats$/);
  const feeWithChange = Number(((await feeCell.textContent()) ?? '').replace(/\D/g, ''));
  expect(feeWithChange, 'the fee with a change output, read from the ledger').toBeGreaterThan(0);
  await first.close();

  // Common sats only: a plain sendtoaddress can put the coinbase's first sats
  // (and the cats on them) onto this output, and an asset coin has no pick.
  const sats = 546 + feeWithChange;
  await fundCommonSats(paymentAddress, sats / 1e8);
  const coins = (await getUtxos(paymentAddress)).filter((u) => u.value === sats);
  expect(coins, `exactly one ${sats} sat coin at the payment address`).toHaveLength(1);
  const { txid } = coins[0];

  const mint = await openMint();
  const list = await openCoinList(mint, 'mint-expert');
  await expect(list.getByTestId(`utxo-row-${txid}-${coins[0].vout}`).getByTestId('utxo-content-line'), 'the funded coin scans as plain bitcoin').toHaveText(['Plain bitcoin']);
  await list.getByTestId(`utxo-pick-${txid}`).check();
  const leftover = mint.locator('.cost-row-sub');
  await expect(leftover).toHaveCount(1);
  // The ledger open, so the alignment check measures the sub-row, not an empty set.
  if ((await mint.locator('details.cost-line').getAttribute('open')) === null) await mint.locator('.cost-summary').click();
  await expect(leftover).toBeVisible();
  await expect(leftover.locator('th')).toHaveText('Leftover to the miners');
  // Directly under the fee row it is part of.
  await expect(mint.locator('.cost-row').nth(1)).toHaveClass(/cost-row-sub/);
  await capture(mint, 'mint-leftover-subrow', { focus: mint.getByTestId('mint-summary-section'), align: 'form' });
  await mint.close();
});

