/**
 * @test-kind unit
 * Real:   Transfer component with its real template and children (FeesPicker, UtxoPicker, FundingAssetList,
 *         WalletConnect); the SDK Cat21TransferOrchestrator on the production port wiring (cat21OrchestratorPorts,
 *         'derive'), the SDK Cat21Service and UtxoContentScanner, recommendFunding; CatUtxoLookupService, OrdApiService
 * Faked:  fetch (testing/funding-fetch.fixtures): electrs' UTXO list (fundingCoin rows built on electrsConfirmedUtxoFixture, ordpool-sdk/testing), the fee tiers
 *         (preciseFeesFixture, ordpool-sdk) and ord + cat21-ord /output (inscribedOutputFixture,
 *         notIndexedOutputFixture, ordpool-sdk)
 *         unnamed-assets only: the orchestrator's scan port answers 'has-assets' with no detail, or with a detail
 *         whose fields are all empty (ContentScanPort shape), the answers a port that cannot name assets gives
 *         HttpClient -> HttpTestingController: cat21-ord /address for the holdings list answers no cats (the
 *         OrdAddressResponse shape ord-api.service.spec pins), or 400 with the body ord.cat21.space sent on
 *         2026-12-11 for an address over its output limit, or 503 / 504
 *         the broadcast (POST /api/tx, answered with the txid as esplora does)
 *         window.Cat21Provider (the wallet API) -> installFakeCat21Provider, signing with the test wallet's keys
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         The cat to send is set on the real orchestrator (setCatUtxo), as the page does after a pick
 * Proves: each expert-required cause renders its own warning (named assets listed and linked, unnamed assets,
 *         unknown content), the transfer CTA stays disabled and no coin carries the recommended star; a
 *         separate-address wallet whose only cover is unnamed or unchecked gets that warning and a disabled CTA,
 *         never an empty notice beside an enabled CTA; the asset notice names the coin, keeps the CTA enabled
 *         and the star; a transfer that reaches the orchestrator on expert-required is refused with a
 *         FundingBlockedError whose cause and coin are the ones the warning shows, and signs nothing; on the
 *         notice the CTA transfers the cat, funded by that coin; a holdings lookup that ord refuses (400 too many
 *         outputs) or cannot serve (503, 504) shows its notice in the cat field instead of "no cats" or a picker
 */
import { jest, describe, it, expect, afterEach, beforeEach } from '@jest/globals';
import { Subject } from 'rxjs';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';

import { BROADCAST_OUTCOME_UNKNOWN_LEAD, Cat21Service, Cat21TransferOrchestrator, CatUtxoContent, ContentScanPort, COST_LINE_LABELS, estimateTransferBeforeConnect, formatSatAmount, isFundingBlockedError, LEDGER_LABELS, Network, normalizeInscriptionId, outpointKey, parseCatId, REQUEST_LEFT_OPEN, TxnOutput, UtxoContentScanner, WALLET_LEFT, WalletInfo, WalletService } from 'ordpool-sdk';

import { OUTSPEND_ANSWERS, TEST_BID_STRANGER_ADDRESS, cleanOutputFixture, inscribedOutputFixture, notIndexedOutputFixture } from 'ordpool-sdk/testing';

import { environment } from '../../../environments/environment';
import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';
import { cat21OrchestratorPorts } from '../../shared/cat21-orchestrator-ports';
import { Transfer } from './transfer';
import { ASKED_TEXT, AskedPage, expectDeclinedThenSigned, expectNoSecondRequest, expectNotConnected, expectOnlyTheNewSignatureCounts, expectWaitingBefore, expectWalletLeft, silentWallet, WALLET_GONE_ORDERS } from '../../testing/silent-wallet';
import { FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch, coinAnswers, ReadOfCatCoin, readsOfCatCoin, withGoods } from '../../testing/funding-fetch.fixtures';
import { memoryHistory, oneCatUtxo, quietOpenSends } from '../../testing/orchestrator-ports.fixtures';
import { inscriptionIds, openCounts, shownCounts } from '../../testing/counted-assets';
import { WalletServiceStub } from '../../testing/wallet.fixtures';
import {
  TEST_ORDINALS_ADDRESS,
  TEST_PAYMENT_ADDRESS,
  fundingCoin,
  txidOfThisTest,
  CAT21_WALLET_NOT_CONNECTED,
  CAT21_WALLET_USER_REJECTION,
  installFakeCat21Provider,
  oneAddressTestWallet,
  testWallet,
} from '../../testing/test-wallet.fixtures';
import { expectShortId, expectInscriptionLine } from '../../testing/short-id';
import { openSends } from '../../shared/open-sends/open-sends.service';
import { TOO_LONG_CHAIN, WAIT_FOR_ONE } from '../../testing/refusals';
import { expectNoteOutlivesForm } from '../../testing/open-sends-note';

const INSCRIPTION_ID = `${'e'.repeat(64)}i0`;
/** The cat being sent: an outpoint the funding list does not contain. */
const CAT = { catNumber: 7, catId: parseCatId('a'.repeat(64)), txid: 'c7'.repeat(32), vout: 0, value: 546 };
beforeEach(() => { CAT.txid = txidOfThisTest(0xc7); });

/** Collapse template whitespace so a sentence compares as one line. */
const text = (el: Element | null): string | null => el?.textContent?.replace(/\s+/g, ' ').trim() ?? null;

/** The indexes' answers for the coin of `CAT`, the same cat `oneCatUtxo` names. */
const catCoinAnswers = () => coinAnswers(CAT, { offset: 0, cats: [{ catId: CAT.catId, number: CAT.catNumber }] });

type ScanWiring = 'scanner' | 'bare-has-assets' | 'empty-detail';

/**
 * How long `until` waits for a state, by the clock. A full parallel run loads
 * every worker, and a fixed count of ticks then runs out before the SDK's
 * recompute lands; a deadline holds under that load (the per-test limit is
 * `testTimeout` in jest.config.js).
 */
const UNTIL_MS = 45_000;

let io: FundingFetch | null = null;
let provider: ReturnType<typeof installFakeCat21Provider> | null = null;

afterEach(() => {
  io?.restore();
  io = null;
  provider?.restore();
  provider = null;
});

async function mount(opts: { coins: TxnOutput[]; scan?: ScanWiring; palindromes?: 'on'; catCoin?: 'scanner' | ((outpoint: string) => CatUtxoContent) }) {
  io = installFundingFetch();
  // With palindromes 'on' the scan counts rare palindrome sats (SDK consumer note 7);
  // the captured regtest coin of cleanOutputFixture holds one, sat 664999999466.
  const config = opts.palindromes === 'on'
    ? { ...FUNDING_TEST_CONFIG, contentScan: { network: Network.Regtest, rarePalindromes: 'on' as const } }
    : FUNDING_TEST_CONFIG;
  io.setUtxos(TEST_PAYMENT_ADDRESS, opts.coins);
  const cat21 = new Cat21Service(FUNDING_TEST_SERVICE_CONFIG, Network.Mainnet);
  const scanner = new UtxoContentScanner(config);
  const ports: Record<ScanWiring, ContentScanPort> = {
    scanner,
    'bare-has-assets': { classify: async () => 'has-assets' },
    'empty-detail': {
      classify: async () => ({ verdict: 'has-assets', assets: { inscriptionIds: [], runeNames: [], catIds: [], cats: [], catSat: null, rareSat: null, rareSats: [], moreRareSats: false, incomplete: false } }),
    },
  };
  const sends = quietOpenSends();
  const orch = new Cat21TransferOrchestrator({
    history: memoryHistory(),
    openSends: sends,
    ...cat21OrchestratorPorts(cat21, config, Network.Mainnet, 'derive'),
    scan: ports[opts.scan ?? 'scanner'],
    // By default the cat UTXO holds its cat alone; 'scanner' reads it from the indexes.
    catUtxoContent: opts.catCoin === 'scanner' ? scanner : { inspectCatUtxo: async (outpoint: string) => (typeof opts.catCoin === 'function' ? opts.catCoin(outpoint) : oneCatUtxo(outpoint, CAT.catNumber)) },
  });
  const wallets = new WalletServiceStub();

  await TestBed.configureTestingModule({
    imports: [Transfer],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: cat21Config, useValue: config },
      { provide: bitcoinNetwork, useValue: Network.Mainnet },
      { provide: Cat21Service, useValue: cat21 },
      { provide: UtxoContentScanner, useValue: scanner },
      { provide: WalletService, useValue: wallets },
      { provide: Cat21TransferOrchestrator, useValue: orch },
      { provide: openSends, useValue: sends },
    ],
  }).compileComponents();

  const fixture: ComponentFixture<Transfer> = TestBed.createComponent(Transfer);
  const component = fixture.componentInstance;
  const el: HTMLElement = fixture.nativeElement;
  const http = TestBed.inject(HttpTestingController);
  fixture.detectChanges();

  async function until(done: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + UNTIL_MS;
    for (;;) {
      fixture.detectChanges();
      if (done()) return;
      if (Date.now() >= deadline) break; // after the look, so a slow machine's last state still counts
      await new Promise((r) => setTimeout(r, 0));
    }
    const s = orch.getSnapshot();
    throw new Error(`never reached: ${what} (status ${component.fundingRecommendation().status}, state ${s.state}, SDK: ${s.userMessage ?? 'none'} | ${s.errorMessage ?? 'none'})`);
  }

  /** Connect `w`, answer its holdings, pick the cat and a recipient, and wait for the SDK's verdict. */
  async function connect(w: WalletInfo, status: string): Promise<void> {
    wallets.connectedWalletSubject.next(w);
    fixture.detectChanges();
    http
      .expectOne(`${environment.ordExplorer}/address/${w.ordinalsAddress}`)
      .flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    orch.setCatUtxo(CAT);
    component.onRecipientChange(TEST_ORDINALS_ADDRESS);
    await until(() => component.fundingRecommendation().status === status, `funding status ${status}`);
  }

  /**
   * Open the coin list the way a person does: "Change" in the cost line (the
   * list's one way in while a coin is spent). A no-op when the list is open.
   */
  const openList = (): void => {
    if (el.querySelector('[data-testid="utxo-picker-list"]')) return;
    (el.querySelector('[data-testid="cost-change-coin"]') as HTMLButtonElement | null)?.click();
    fixture.detectChanges();
  };
  /** An element of the page; one of the coin list (`utxo-…`) is reached through `openList`. */
  const q = (testid: string) => {
    if (testid.startsWith('utxo-')) openList();
    return el.querySelector(`[data-testid="${testid}"]`);
  };
  const cta = () => el.querySelector('button[data-testid="transfer-cta"]') as HTMLButtonElement;
  /** The indexer's answer to "which cat has this number": the cat of `CAT`. */
  const answerNumber = (catNumber = CAT.catNumber) => http.expectOne((r) => r.url.endsWith(`/api/cat/${catNumber}`)).flush({ catNumber, txHash: CAT.catId });
  const star = () => (openList(), el).querySelector('[data-testid="utxo-recommended"]');

  return { answerNumber, fixture, component, el, orch, until, connect, q, cta, star, openList, http, wallets };
}

describe('Transfer: the expert-required warning names its cause', () => {

  // `many-assets`: more of one kind than anyone reads by name blocks on every
  // wallet, also one with a separate payment address. Without a warning the
  // button would be off and nothing would say why.
  it('many-assets (separate-address wallet, 12 inscriptions): the button is off, the warning counts them and opens the full list', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `${(i + 1).toString(16).padStart(64, '0')}i0`);
    const coin = fundingCoin(30_000, 0xd2);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: ids }));
    await m.connect(testWallet(), 'expert-required');
    expect(m.cta().disabled).toBe(true);
    expect(m.q('transfer-funding-expert-required')?.getAttribute('data-cause')).toBe('many-assets');
    const line = m.q('transfer-funding-expert-required-inscription') as HTMLDetailsElement;
    expect(line.querySelector('summary')?.textContent).toBe('12\u00a0inscriptions');
    line.open = true;
    line.dispatchEvent(new Event('toggle'));
    m.fixture.detectChanges();
    expect([...line.querySelectorAll('a')].map((a) => a.getAttribute('title')).sort()).toEqual(ids);
    expect(m.q('transfer-asset-notice')).toBeNull();
    expect(m.component.resolvedFundingUtxo()).toBeNull();
    expect(text(m.q('transfer-expert-list-line'))).toBe('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');

    // The person's own pick is the way on: then the coin is named as the one being spent.
    (m.q(`utxo-pick-override-${coin.txid}`) as HTMLInputElement).click();
    await m.until(() => m.q('transfer-asset-notice') !== null && !m.cta().disabled, 'the picked coin, button on');
    expect(text(m.q('transfer-asset-notice-heading'))).toBe('This payment uses a coin that carries assets');
    expect(m.q('transfer-funding-expert-required')).toBeNull();
    expect(m.q('transfer-expert-list-line')).toBeNull();
  });

  // The SDK's sentence with the amount and the address, nothing of our own beside it.
  it('nothing covers: the SDK\'s sentence, word for word, and the button off', async () => {
    const coin = fundingCoin(100, 0xd3);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin));
    await m.connect(testWallet(), 'insufficient');
    await m.until(() => m.orch.getSnapshot().insufficientFunds !== null, 'the SDK names the shortfall');
    const shortfall = m.orch.getSnapshot().insufficientFunds;
    expect(shortfall?.kind).toBe('too-little');
    expect(shortfall?.requiredSats).toBeGreaterThan(100);
    await m.until(() => m.q('transfer-insufficient') !== null, 'the shortfall sentence');
    expect(m.q('transfer-insufficient')?.querySelector('[data-testid="insufficient-funds-message"]')?.textContent).toBe(shortfall?.userMessage);
    expect(shortfall?.userMessage).toContain(TEST_PAYMENT_ADDRESS);
    expect(m.cta().disabled).toBe(true);
  });

  it('named-assets (one-address wallet, inscribed coin): the warning lists the inscription, linked', async () => {
    const coin = fundingCoin(30_000, 0x71);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(oneAddressTestWallet(), 'expert-required');

    expect(t.q('transfer-funding-expert-required')?.getAttribute('data-cause')).toBe('named-assets');
    expect(text(t.q('transfer-funding-expert-required-text'))).toBe(
      'They leave the coin and go to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(t.q('transfer-funding-expert-required-choose'))).toBe('Choose a coin');
    expect(text(t.q('transfer-funding-expert-required-heading'))).toBe('Choose a coin for this payment');
    expect(text(t.q('transfer-expert-list-line'))).toBe('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');
    const link = t.q('transfer-funding-expert-required-inscription') as HTMLAnchorElement;
    expectInscriptionLine(link, INSCRIPTION_ID);
    expect(link.getAttribute('href')).toBe(`https://ordpool.space/tx/${'e'.repeat(64)}?artifact=${INSCRIPTION_ID}`);
    expect(t.q('transfer-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('named-assets: the transfer CTA is disabled', async () => {
    const coin = fundingCoin(30_000, 0x72);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expect(t.cta().disabled).toBe(true);
  });

  it('named-assets: the picker lists the coin and marks none as recommended', async () => {
    const coin = fundingCoin(30_000, 0x73);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expect(t.q(`utxo-row-${coin.txid}-${coin.vout}`)).not.toBeNull();
    expect(t.star()).toBeNull();
  });

  it.each<[string, ScanWiring]>([
    ['a bare has-assets verdict', 'bare-has-assets'],
    ['a detail that names nothing', 'empty-detail'],
  ])('unnamed-assets on a separate-address wallet (%s): its own warning, never a notice', async (_label, scan) => {
    const coin = fundingCoin(30_000, 0x74);
    const t = await mount({ coins: [coin], scan });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'expert-required');

    expect(t.q('transfer-funding-expert-required')?.getAttribute('data-cause')).toBe('unnamed-assets');
    expect(text(t.q('transfer-expert-list-line'))).toBe('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');
    expect(text(t.q('transfer-funding-expert-required-text'))).toBe(
      'Whatever it carries leaves the coin and goes to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(t.q('transfer-funding-expert-required-heading'))).toBe('Choose a coin for this payment');
    expect(text(t.q('transfer-funding-expert-required-incomplete'))).toBe('It carries assets that could not be named.');
    expect(t.q('transfer-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it.each<[string, ScanWiring]>([
    ['a bare has-assets verdict', 'bare-has-assets'],
    ['a detail that names nothing', 'empty-detail'],
  ])('unnamed-assets (%s): the transfer CTA is disabled and no coin carries the star', async (_label, scan) => {
    const coin = fundingCoin(30_000, 0x75);
    const t = await mount({ coins: [coin], scan });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'expert-required');
    expect(t.cta().disabled).toBe(true);
    expect(t.star()).toBeNull();
  });

  it('unknown-content (separate-address wallet, only a coin ord has not indexed): its own warning', async () => {
    const coin = fundingCoin(30_000, 0x76);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await t.connect(testWallet(), 'expert-required');

    expect(t.q('transfer-funding-expert-required')?.getAttribute('data-cause')).toBe('unknown-content');
    // The SDK's muted line over the list (expertRequiredListLine).
    expect(text(t.q('transfer-expert-list-line'))).toBe('What these coins carry could not be checked. Check again, or pick one below to pay with it anyway.');
    expect(text(t.q('transfer-funding-expert-required-text'))).toBe(
      'Whatever it carries leaves the coin and goes to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(t.q('transfer-funding-expert-required-heading'))).toBe('Choose a coin for this payment');
    expect(text(t.q('transfer-funding-expert-required-incomplete'))).toBe('What it carries could not be checked.');
    expect(t.q('transfer-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('unknown-content: the transfer CTA is disabled and no coin carries the star', async () => {
    const coin = fundingCoin(30_000, 0x77);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await t.connect(testWallet(), 'expert-required');
    expect(t.cta().disabled).toBe(true);
    expect(t.star()).toBeNull();
  });
});

describe('Transfer: the asset notice (separate-address wallet, named assets) stays a notice', () => {

  it('names the inscription on the coin', async () => {
    const coin = fundingCoin(30_000, 0x78);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'asset-notice');
    expectInscriptionLine(t.q('transfer-asset-notice-inscription'), INSCRIPTION_ID);
    expect(t.q('transfer-funding-expert-required')).toBeNull();
  });

  /* jscpd:ignore-start -- per-consumer B1 seam test, same shape as mint/place-bid
     on purpose; each proves its own page names the picked coin. */
  // B1: after an explicit pick, the notice names the coin the transfer WILL spend.
  it('after picking a different asset coin, the notice names the PICKED coin', async () => {
    const INSCRIPTION_A = `${'a'.repeat(64)}i0`;
    const INSCRIPTION_B = `${'b'.repeat(64)}i0`;
    const recommended = fundingCoin(30_000, 0x7a);
    const picked = fundingCoin(60_000, 0x7b);
    const t = await mount({ coins: [recommended, picked] });
    io!.setOutput(outpointKey(recommended), inscribedOutputFixture(INSCRIPTION_A));
    io!.setOutput(outpointKey(picked), inscribedOutputFixture(INSCRIPTION_B));
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => t.q('transfer-asset-notice') !== null, 'notice rendered');
    expectInscriptionLine(t.q('transfer-asset-notice-inscription'), INSCRIPTION_A);

    t.openList();

    (t.el.querySelector(`input[data-testid="utxo-pick-override-${picked.txid}"]`) as HTMLButtonElement).click();
    await t.until(
      () => t.component.resolvedFundingUtxo()?.txid === picked.txid
        && t.component.resolvedFundingStatus() !== 'scanning',
      'picked coin resolved',
    );
    expectInscriptionLine(t.q('transfer-asset-notice-inscription'), INSCRIPTION_B);
  });
  /* jscpd:ignore-end */

  /* jscpd:ignore-start -- per-consumer seam test, same shape as place-bid on
     purpose; each proves its own page binds the notice to the spent coin. */
  // The notice above the button binds to the coin the transfer SPENDS
  // (resolvedFundingUtxo), never to the recommendation or its status.
  async function pickCoin(t: Awaited<ReturnType<typeof mount>>, c: TxnOutput): Promise<void> {
    t.openList();
    // An asset coin's radio is `utxo-pick-override-<txid>`, any other coin's `utxo-pick-<txid>`.
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${c.txid}"]`) as HTMLInputElement).click();
    await t.until(
      () => t.component.resolvedFundingUtxo()?.txid === c.txid && t.component.resolvedFundingStatus() !== 'scanning',
      'picked coin resolved',
    );
  }

  it('A: expert-required (one-address), a deliberate pick of another asset coin: the notice names the PICKED coin, not the recommended one', async () => {
    const INSCRIPTION_A = `${'a'.repeat(64)}i0`;
    const INSCRIPTION_B = `${'b'.repeat(64)}i0`;
    const recommended = fundingCoin(30_000, 0x7c);
    const picked = fundingCoin(60_000, 0x7d);
    const t = await mount({ coins: [recommended, picked] });
    io!.setOutput(outpointKey(recommended), inscribedOutputFixture(INSCRIPTION_A));
    io!.setOutput(outpointKey(picked), inscribedOutputFixture(INSCRIPTION_B));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expectInscriptionLine(t.q('transfer-funding-expert-required-inscription'), INSCRIPTION_A);

    await pickCoin(t, picked);

    expect(t.component.fundingRecommendation().status).toBe('expert-required');
    expectInscriptionLine(t.q('transfer-asset-notice-inscription'), INSCRIPTION_B);
    expect(t.el.querySelectorAll('[data-testid$="-inscription"]').length).toBe(1);
    expect(t.q('transfer-funding-expert-required')).toBeNull();
  });

  it('B: a clean coin covers, a deliberate pick of an asset coin: the notice names it above the button', async () => {
    const INSCRIPTION_B = `${'b'.repeat(64)}i0`;
    const clean = fundingCoin(200_000, 0x7e);
    const picked = fundingCoin(60_000, 0x7f);
    const t = await mount({ coins: [clean, picked] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(picked), inscribedOutputFixture(INSCRIPTION_B));
    await t.connect(testWallet(), 'auto');
    expect(t.q('transfer-asset-notice')).toBeNull();

    await pickCoin(t, picked);

    expect(t.component.fundingRecommendation().status).toBe('auto');
    expect(text(t.q('transfer-asset-notice-heading'))).toBe('This payment uses a coin that carries assets');
    expectInscriptionLine(t.q('transfer-asset-notice-inscription'), INSCRIPTION_B);
  });

  it('B, content unknown: a deliberate pick of a coin ord has not indexed is named as unchecked', async () => {
    const clean = fundingCoin(200_000, 0x80);
    const picked = fundingCoin(60_000, 0x81);
    const t = await mount({ coins: [clean, picked] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(picked), notIndexedOutputFixture());
    await t.connect(testWallet(), 'auto');

    await pickCoin(t, picked);

    expect(text(t.q('transfer-asset-notice-heading'))).toBe('This payment uses a coin whose contents could not be checked');
  });
  /* jscpd:ignore-end */

  it('keeps the transfer CTA enabled and marks the asset coin "Best fit", never "Recommended"', async () => {
    const coin = fundingCoin(30_000, 0x79);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => !t.cta().disabled, 'CTA enabled');
    const row = t.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(text(row?.querySelector('[data-testid="utxo-best-fit"]') ?? null)).toBe('Best fit');
    expect(row?.querySelector('[data-testid="utxo-recommended"]')).toBeNull();
  });

  it('a clean coin on auto is "Recommended"', async () => {
    const coin = fundingCoin(200_000, 0x7f);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(testWallet(), 'auto');
    const row = t.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(text(row?.querySelector('[data-testid="utxo-recommended"]') ?? null)).toBe('Recommended');
  });
});

describe('Transfer: a blocked transfer renders the facts the FundingBlockedError carries', () => {

  it('named-assets: a transfer that reaches the orchestrator is refused with the cause and coin the warning shows; nothing is signed', async () => {
    const coin = fundingCoin(30_000, 0x7a);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    provider = installFakeCat21Provider();
    await t.connect(oneAddressTestWallet(), 'expert-required');
    const transferSpy = jest.spyOn(t.orch, 'transfer');

    // The disabled CTA keeps a person out; a stale click reaches the handler directly.
    await expect(t.component.onTransferClick()).resolves.toBeUndefined();
    t.fixture.detectChanges();

    const err: unknown = await (transferSpy.mock.results[0]!.value as Promise<unknown>).catch((e: unknown) => e);
    expect(isFundingBlockedError(err)).toBe(true);
    if (!isFundingBlockedError(err)) return;
    expect(err.cause).toBe('named-assets');
    expect(t.q('transfer-funding-expert-required')?.getAttribute('data-cause')).toBe(err.cause);
    expect(err.recommendation.recommended).toEqual({
      txid: coin.txid,
      vout: coin.vout,
      value: 30_000,
      bucket: 'assets',
      assets: { inscriptionIds: [INSCRIPTION_ID], runeNames: [], catIds: [], cats: [], catSat: null, rareSat: null, rareSats: [], moreRareSats: false, incomplete: false, runeBalances: null },
    });
    expectInscriptionLine(t.q('transfer-funding-expert-required-inscription'), err.recommendation.recommended.assets?.inscriptionIds[0]);
    expect(t.cta().disabled).toBe(true);
    expect(provider.requests).toEqual([]);
    expect(io!.broadcasts).toEqual([]);
  });
});

/**
 * Every warning and notice stands before the button in the document, so a
 * person meets it before the click (HQ "Never let a user spend an asset to
 * the miners by accident": a notice shown after the click does not count).
 */
describe('Transfer: every funding warning stands before the button', () => {
  const before = (a: Element | null, b: Element | null): boolean =>
    !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it('expert-required, named assets (one-address wallet)', async () => {
    const coin = fundingCoin(30_000, 0xe1);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expect(before(t.q('transfer-funding-expert-required'), t.cta())).toBe(true);
  });

  it('expert-required, unnamed assets (bare has-assets verdict)', async () => {
    const coin = fundingCoin(30_000, 0xe2);
    const t = await mount({ coins: [coin], scan: 'bare-has-assets' });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'expert-required');
    expect(t.q('transfer-funding-expert-required')?.getAttribute('data-cause')).toBe('unnamed-assets');
    expect(before(t.q('transfer-funding-expert-required'), t.cta())).toBe(true);
  });

  it('expert-required, content unknown (a coin ord has not indexed)', async () => {
    const coin = fundingCoin(30_000, 0xe3);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await t.connect(testWallet(), 'expert-required');
    expect(t.q('transfer-funding-expert-required')?.getAttribute('data-cause')).toBe('unknown-content');
    expect(before(t.q('transfer-funding-expert-required'), t.cta())).toBe(true);
  });

  it('asset-notice (separate-address wallet, named assets)', async () => {
    const coin = fundingCoin(30_000, 0xe4);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => t.q('transfer-asset-notice') !== null, 'notice rendered');
    expect(before(t.q('transfer-asset-notice'), t.cta())).toBe(true);
  });

  it('a deliberate pick of an asset coin while a clean coin covers', async () => {
    const clean = fundingCoin(200_000, 0xe5);
    const picked = fundingCoin(30_000, 0xe6);
    const t = await mount({ coins: [clean, picked] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(picked), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'auto');
    t.openList();
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${picked.txid}"]`) as HTMLInputElement).click();
    await t.until(() => t.q('transfer-asset-notice') !== null, 'notice for the picked coin');
    expect(before(t.q('transfer-asset-notice'), t.cta())).toBe(true);
  });
});

/**
 * SDK ad62e0c on this page (consumer note 1, 3, 6): a deliberately picked coin
 * says why it is not plain bitcoin, every rare sat on a coin gets its own
 * linked line, and a coin whose full ord could not answer for everything is
 * never named. Every case also pins the notice before the button.
 */
describe('Transfer: what a coin that is not plain bitcoin says, before the button', () => {
  const before = (a: Element | null, b: Element | null): boolean =>
    !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  type Mounted = Awaited<ReturnType<typeof mount>>;
  async function pick(t: Mounted, c: TxnOutput): Promise<void> {
    t.openList();
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${c.txid}"]`) as HTMLInputElement).click();
    await t.until(() => t.q('transfer-asset-notice') !== null && !t.cta().disabled, 'notice for the picked coin, button enabled');
  }
  const heading = (t: Mounted) => text(t.q('transfer-asset-notice-heading'));

  it('7: with rare palindromes on, the captured regtest coin names its 3D palindrome, linked to its sat, in the warning and on the card, before the button', async () => {
    const coin = fundingCoin(60_000, 0xf8);
    const t = await mount({ coins: [coin], palindromes: 'on' });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(oneAddressTestWallet(), 'expert-required');
    const line = t.q('transfer-funding-expert-required-raresat');
    expect(text(line)).toBe('Rare sat: 3D palindrome 664999999466');
    expect(line?.getAttribute('href')).toBe('/sat/664999999466');
    const cardLines = [...(t.q(`utxo-row-${coin.txid}-${coin.vout}`)?.querySelectorAll('[data-testid="utxo-content-line"]') ?? [])].map((l) => text(l));
    expect(cardLines).toEqual(['Rare sat: 3D palindrome 664999999466']);
    expect(before(t.q('transfer-funding-expert-required'), t.cta())).toBe(true);
  });

  it('7: with rare palindromes off, the same coin is plain bitcoin', async () => {
    const coin = fundingCoin(60_000, 0xf9);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(oneAddressTestWallet(), 'auto');
    expect(t.q('transfer-funding-expert-required')).toBeNull();
  });

  it('1: a picked coin whose scan failed: "could not be checked", the button enabled, the notice before it', async () => {
    const clean = fundingCoin(200_000, 0xf1);
    const failed = fundingCoin(30_000, 0xf2);
    const t = await mount({ coins: [clean, failed] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(failed), notIndexedOutputFixture());
    await t.connect(testWallet(), 'auto');
    await pick(t, failed);
    expect(heading(t)).toBe('This payment uses a coin whose contents could not be checked');
    expect(t.cta().disabled).toBe(false);
    expect(before(t.q('transfer-asset-notice'), t.cta())).toBe(true);
  });

  it('1: a picked coin with assets the scan could not name: "could not be named", the button enabled, the notice before it', async () => {
    const coin = fundingCoin(30_000, 0xf3);
    const t = await mount({ coins: [coin], scan: 'bare-has-assets' });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    await t.connect(testWallet(), 'expert-required');
    await pick(t, coin);
    expect(heading(t)).toBe('This payment uses a coin with assets that could not be named');
    expect(t.cta().disabled).toBe(false);
    expect(before(t.q('transfer-asset-notice'), t.cta())).toBe(true);
  });

  it('3: a coin with two block starts names two rare sats, each linked to its sat page, before the button', async () => {
    const coin = fundingCoin(30_000, 0xf4);
    const t = await mount({ coins: [coin] });
    const plain = cleanOutputFixture();
    io!.setOutput(outpointKey(coin), { ...plain, ord: { ...plain.ord, sat_ranges: [[5_000_000_000, 5_000_000_300], [10_000_000_000, 10_000_000_300]] } });
    await t.connect(oneAddressTestWallet(), 'expert-required');
    const lines = [...t.el.querySelectorAll('[data-testid="transfer-funding-expert-required-raresat"]')] as HTMLAnchorElement[];
    expect(lines.map((a) => a.getAttribute('href'))).toEqual(['/sat/5000000000', '/sat/10000000000']);
    expect(before(t.q('transfer-funding-expert-required'), t.cta())).toBe(true);
  });

  it('6: a full ord that cannot answer for runes: the inscription it names, "Other content on this coin could not be checked", "could not be checked", before the button', async () => {
    const coin = fundingCoin(30_000, 0xf5);
    const t = await mount({ coins: [coin] });
    const inscribed = inscribedOutputFixture(INSCRIPTION_ID);
    io!.setOutput(outpointKey(coin), { ...inscribed, ord: { ...inscribed.ord, runes: null } } as typeof inscribed);
    await t.connect(testWallet(), 'expert-required');
    await pick(t, coin);
    expect(heading(t)).toBe('This payment uses a coin whose contents could not be checked');
    expectInscriptionLine(t.q('transfer-asset-notice-inscription'), INSCRIPTION_ID);
    expect(text(t.q('transfer-asset-notice-incomplete'))).toBe('Other content on this coin could not be checked');
    expect(before(t.q('transfer-asset-notice'), t.cta())).toBe(true);
  });
});

describe('Transfer: the asset notice proceeds to a transfer funded by the noticed coin', () => {

  it('a separate-address wallet whose only cover carries a named inscription transfers after the notice, funded by that coin', async () => {
    const coin = fundingCoin(30_000, 0x7b);
    const t = await mount({ coins: [coin] });
    io!.setCoinAnswers(catCoinAnswers());
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => t.q('transfer-asset-notice') !== null && !t.cta().disabled, 'notice beside an enabled CTA');
    expectInscriptionLine(t.q('transfer-asset-notice-inscription'), INSCRIPTION_ID);

    t.cta().click();
    await t.until(() => t.q('transfer-success') !== null, 'transfer success');

    expect(io!.broadcasts).toHaveLength(1);
    const tx = btc.Transaction.fromRaw(hex.decode(io!.broadcasts[0]!), { allowUnknownOutputs: true });
    const inputs = Array.from({ length: tx.inputsLength }, (_, i) => `${hex.encode(tx.getInput(i).txid!)}:${tx.getInput(i).index}`);
    expect(inputs).toEqual([`${CAT.txid}:${CAT.vout}`, outpointKey(coin)]);
    expect(tx.getOutput(0).amount).toBe(546n);
    expect(tx.lockTime).toBe(21);
    expect(io!.unexpected).toEqual([]);
  });
});

/**
 * A cat coin that carries runes beside the cat: the SDK asks for a
 * confirmation by name instead of refusing the transfer (SDK consumer note
 * 10). One checkbox, never ticked by default, its label the request's
 * statements word for word; the button waits for the tick; a changed request
 * starts unticked. A transfer to the wallet's own address raises no request,
 * so these cases send to a stranger.
 */
describe('Transfer: runes on the cat coin are confirmed with a checkbox, not refused', () => {
  const before = (a: Element | null, b: Element | null): boolean =>
    !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const withRunes = (amount: string) => (outpoint: string): CatUtxoContent => ({
    ...oneCatUtxo(outpoint, CAT.catNumber),
    runeNames: ['UNCOMMON•GOODS'],
    runeBalances: { 'UNCOMMON•GOODS': { amount, divisibility: 0, symbol: '⧉' } },
  });
  const withInscriptions = (satpoint: (outpoint: string) => string | null) => (outpoint: string): CatUtxoContent => ({
    ...oneCatUtxo(outpoint, CAT.catNumber),
    assets: [...oneCatUtxo(outpoint, CAT.catNumber).assets, ...inscriptionIds(12).map((inscriptionId) => ({ kind: 'inscription' as const, inscriptionId, number: 7, satpoint: satpoint(outpoint), sat: null }))],
  });
  type Mounted = Awaited<ReturnType<typeof mount>>;
  async function toStranger(t: Mounted): Promise<void> {
    t.wallets.connectedWalletSubject.next(testWallet());
    t.fixture.detectChanges();
    t.http.expectOne(`${environment.ordExplorer}/address/${TEST_ORDINALS_ADDRESS}`).flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    t.orch.setCatUtxo(CAT);
    t.component.onRecipientChange(TEST_BID_STRANGER_ADDRESS);
    await t.until(() => t.component.assetConsentRequest() !== null, 'a consent request');
  }
  const box = (t: Mounted) => t.q('transfer-consent-box') as HTMLInputElement | null;
  const statements = (t: Mounted) => [...t.el.querySelectorAll('[data-testid="transfer-consent-statement"]')].map((n) => n.textContent);

  it('shows the SDK\'s statements beside an unticked box, above a disabled button', async () => {
    const coin = fundingCoin(200_000, 0xc1);
    const t = await mount({ coins: [coin], catCoin: withRunes('1') });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await toStranger(t);
    const request = t.orch.getSnapshot().assetConsentRequest;
    expect(request?.statements.length).toBeGreaterThan(0);
    expect(statements(t)).toEqual(request?.statements);
    expect(box(t)?.checked).toBe(false);
    expect(t.cta().disabled).toBe(true);
    expect(before(t.q('transfer-consent'), t.cta())).toBe(true);
  });

  it('twelve inscriptions to a stranger: one statement counts them, its list names each before the box', async () => {
    const coin = fundingCoin(200_000, 0xdb);
    const t = await mount({ coins: [coin], catCoin: withInscriptions((o) => `${o}:100`) });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await toStranger(t);
    expect(statements(t)).toHaveLength(1);
    expect(statements(t)[0]).toContain('12\u00a0inscriptions');
    const lists = openCounts(t.q('transfer-consent'), () => t.fixture.detectChanges());
    expect(lists).toEqual(shownCounts(t.orch.getSnapshot().assetConsentRequest?.statementDetails[0].counts ?? []));
    expect(lists[0].items.map((i) => i.title)).toEqual(inscriptionIds(12));
    expect(box(t)?.checked).toBe(false);
  });

  it('a refusal no box lifts, with twelve inscriptions the index cannot place: listed beside the sentence', async () => {
    const coin = fundingCoin(200_000, 0xc8);
    const t = await mount({ coins: [coin], catCoin: withInscriptions(() => null) });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    t.wallets.connectedWalletSubject.next(testWallet());
    t.fixture.detectChanges();
    t.http.expectOne(`${environment.ordExplorer}/address/${TEST_ORDINALS_ADDRESS}`).flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    t.orch.setCatUtxo(CAT);
    t.component.onRecipientChange(TEST_BID_STRANGER_ADDRESS);
    await t.until(() => t.orch.getSnapshot().failureCode === 'cat-utxo-refused', 'the refusal');
    const [list] = openCounts(t.q('transfer-error-counts'), () => t.fixture.detectChanges());
    expect(list.items.map((i) => i.title)).toEqual(inscriptionIds(12));
    expect(box(t)).toBeNull();
  });

  it('a tick frees the button and the transfer reaches the wallet; untick locks it again', async () => {
    const coin = fundingCoin(200_000, 0xc2);
    const t = await mount({ coins: [coin], catCoin: withRunes('1') });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await toStranger(t);
    box(t)?.click();
    await t.until(() => !t.cta().disabled, 'button free after the tick');
    box(t)?.click();
    await t.until(() => t.cta().disabled, 'button locked after the untick');
    box(t)?.click();
    await t.until(() => !t.cta().disabled, 'button free again');
    provider = installFakeCat21Provider();
    t.cta().click();
    await t.until(() => provider!.requests.length > 0, 'the wallet asked to sign');
    expect(provider!.requests).toHaveLength(1);
  });

  it.each<[string, (t: Mounted) => void]>([
    ['another account and back', (t) => { t.wallets.connectedWalletSubject.next(OTHER_ACCOUNT); t.fixture.detectChanges(); t.wallets.connectedWalletSubject.next(testWallet()); }],
    ['an empty form, filled again', (t) => { t.component.onResetClick(); }],
  ])('%s: the same request comes back unticked, and the button waits for the tick', async (_what, leaveAndReturn) => {
    const coin = fundingCoin(200_000, 0xc6);
    const t = await mount({ coins: [coin], catCoin: withRunes('1') });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await toStranger(t);
    const token = t.component.assetConsentRequest()?.token;
    box(t)?.click();
    await t.until(() => !t.cta().disabled, 'button free after the tick');
    leaveAndReturn(t);
    t.fixture.detectChanges();
    await t.until(() => t.orch.getSnapshot().state === 'ready' && t.orch.getSnapshot().catUtxo === null, 'the empty form');
    t.orch.setCatUtxo(CAT);
    t.component.onRecipientChange(TEST_BID_STRANGER_ADDRESS);
    await t.until(() => box(t) !== null && t.orch.getSnapshot().previewUpToDate, 'the box again');
    expect(t.component.assetConsentRequest()?.token).toBe(token);
    expect(box(t)?.checked).toBe(false);
    expect(t.cta().disabled).toBe(true);
    box(t)?.click();
    await t.until(() => !t.cta().disabled, 'button free after the new tick');
  });

  it('a request with a new token starts unticked: the tick does not carry over', async () => {
    // The cat coin is read on every recompute; the rune amount on it changes
    // only once the test says so, which changes what leaves and so the token.
    let amount = '1';
    const coin = fundingCoin(200_000, 0xc3);
    const t = await mount({ coins: [coin], catCoin: (o) => withRunes(amount)(o) });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await toStranger(t);
    const first = t.component.assetConsentRequest()?.token;
    box(t)?.click();
    await t.until(() => !t.cta().disabled, 'button free after the tick');

    amount = '2';
    // Any input change recomputes the transfer and reads the cat coin again; a new fee rate is one.
    t.orch.setFeeRate((t.orch.getSnapshot().feeRate ?? 1) + 1);
    await t.until(() => t.component.assetConsentRequest()?.token !== first && t.component.assetConsentRequest() !== null, 'a new request');
    expect(box(t)?.checked).toBe(false);
    expect(t.cta().disabled).toBe(true);
    // The SDK says the confirmation is out of date (consentStale), in its words, above the box.
    expect(t.q('transfer-consent-stale')?.textContent?.trim()).toBe(
      'What goes along with this transaction changed after you confirmed it. Read the list below again and confirm what goes along.',
    );
    expect(before(t.q('transfer-consent-stale'), t.q('transfer-consent'))).toBe(true);
    expect(t.q('transfer-consent-stale')?.getAttribute('role')).toBe('status');
  });

  /**
   * Seam with the SDK: the click reads the coin again, and what it carries is not what was confirmed. The refusal says so
   * in two fields of the snapshot (`userMessage`, `consentStale`); the page shows the sentence once, and a new tick goes on.
   */
  it.each<[string, (outpoint: string) => CatUtxoContent]>([
    ['another rune amount', withRunes('2')],
    ['twelve inscriptions', withInscriptions((o) => `${o}:100`)],
  ])('the coin changes between tick and click (%s): the sentence once, the new list unticked, and a new tick sends', async (_what, changed) => {
    const told = 'What goes along with this transaction changed after you confirmed it.';
    let now: (outpoint: string) => CatUtxoContent = withRunes('1');
    const coin = fundingCoin(200_000, 0xc9);
    const t = await mount({ coins: [coin], catCoin: (o) => now(o) });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await toStranger(t);
    const first = statements(t);
    box(t)?.click();
    await t.until(() => !t.cta().disabled, 'button free after the tick');

    now = changed;
    t.cta().click();
    await t.until(() => t.orch.getSnapshot().failureCode === 'cat-utxo-refused', 'the refused click');
    expect(provider.requests).toEqual([]);
    expect(t.el.textContent!.split(told)).toHaveLength(2);
    expect(before(t.q('transfer-consent-stale'), t.q('transfer-consent'))).toBe(true);
    expect(statements(t)).toEqual(t.orch.getSnapshot().assetConsentRequest?.statements);
    expect(statements(t)).not.toEqual(first);
    expect(box(t)?.checked).toBe(false);
    expect(t.cta().disabled).toBe(true);

    box(t)?.click();
    await t.until(() => !t.cta().disabled, 'button free after the new tick');
    expect(t.el.textContent).not.toContain(told);
    t.cta().click();
    await t.until(() => provider!.requests.length > 0, 'the wallet asked to sign');
    expect(provider.requests).toHaveLength(1);
  });

  it('a first request, never confirmed, shows no out-of-date sentence', async () => {
    const coin = fundingCoin(200_000, 0xc4);
    const t = await mount({ coins: [coin], catCoin: withRunes('1') });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await toStranger(t);
    expect(t.q('transfer-consent')).not.toBeNull();
    expect(t.q('transfer-consent-stale')).toBeNull();
  });
});

/**
 * Seam to the SDK's read of the cat's coin: a rare sat that leaves is named
 * beside a box before the click, one that stays is told as information,
 * without a box.
 */
describe('Transfer: a rare sat on the cat coin', () => {
  const rareSats = (count: number, moreRareSats = false) => (o: string): CatUtxoContent => ({
    ...oneCatUtxo(o, CAT.catNumber), moreRareSats,
    rareSats: Array.from({ length: count }, (_, i) => ({ sat: String((51 + i) * 5_000_000_000), offset: i, block: 51 + i, kind: 'uncommon' as const })),
  });
  const texts = (el: HTMLElement, id: string) => [...el.querySelectorAll(`[data-testid="${id}"]`)].map((n) => text(n));
  const before = (a: Element | null, b: Element | null): boolean => !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  async function ready(count: number, moreRareSats = false) {
    const coin = fundingCoin(200_000, 0xe1);
    const t = await mount({ coins: [coin], catCoin: rareSats(count, moreRareSats) });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'button free');
    return t;
  }

  it('to the own address: one information line above an enabled button, no box', async () => {
    const t = await ready(1);
    expect(texts(t.el, 'transfer-landing-info-line')).toEqual(['The uncommon sat from block 51 is not lost: it stays yours.']);
    const info = t.q('transfer-landing-info');
    expect(info?.classList.contains('c21-hint')).toBe(true);
    expect(info?.closest('.c21-notice, .c21-error')).toBeNull();
    expect(before(info, t.cta())).toBe(true);
    expect(t.q('transfer-consent-box')).toBeNull();
  });

  it('twelve to the own address: the line counts them, and its list links each to its sat page', async () => {
    const t = await ready(12);
    expect(texts(t.el, 'transfer-landing-info-line')).toEqual(['12 rare sats are not lost: they stay yours.']);
    const lists = openCounts(t.q('transfer-landing-info-counts'), () => t.fixture.detectChanges());
    expect(lists).toEqual(shownCounts(t.orch.getSnapshot().landingInfoDetails[0].counts));
    expect([...t.el.querySelectorAll('[data-testid="transfer-landing-info-counts"] a')].map((a) => a.getAttribute('href')))
      .toEqual(Array.from({ length: 12 }, (_, i) => `/sat/${(51 + i) * 5_000_000_000}`));
  });

  it('to a stranger: named beside an unticked box, no information line, and the wallet is asked only after the tick', async () => {
    const t = await ready(1);
    t.component.onRecipientChange(TEST_BID_STRANGER_ADDRESS);
    await t.until(() => t.q('transfer-consent-box') !== null, 'the box');
    const box = t.q('transfer-consent-box') as HTMLInputElement;
    expect(texts(t.el, 'transfer-consent-statement')).toEqual([`I know that the uncommon sat from block 51 goes to the recipient (${TEST_BID_STRANGER_ADDRESS}).`]);
    expect(t.q('transfer-landing-info')).toBeNull();
    expect([box.checked, t.cta().disabled]).toEqual([false, true]);
    expect(before(box, t.cta())).toBe(true);
    provider = installFakeCat21Provider();
    box.click();
    await t.until(() => !t.cta().disabled, 'button free after the tick');
    t.cta().click();
    await t.until(() => provider!.requests.length > 0, 'the wallet asked to sign');
  });

  it('more than the scan lists, to the own address: the line says "more than", its list says that it is not all', async () => {
    const t = await ready(1_000, true);
    expect(texts(t.el, 'transfer-landing-info-line')).toEqual(['More than 1 000 rare sats are not lost: they stay yours.']);
    const [list] = openCounts(t.q('transfer-landing-info-counts'), () => t.fixture.detectChanges());
    expect(list.incomplete).toBe('This coin carries more rare sats than listed here.');
    expect(t.q('transfer-consent-box')).toBeNull();
  });

  it('more than the scan lists, to a stranger: "more than" beside an unticked box, no information line, button off until the tick', async () => {
    const t = await ready(1_000, true);
    t.component.onRecipientChange(TEST_BID_STRANGER_ADDRESS);
    await t.until(() => t.q('transfer-consent-box') !== null, 'the box');
    const box = t.q('transfer-consent-box') as HTMLInputElement;
    expect(texts(t.el, 'transfer-consent-statement')).toEqual([`I know that this coin carries more than 1 000 rare sats, and whatever of them leaves goes to the recipient (${TEST_BID_STRANGER_ADDRESS}).`]);
    expect(t.q('transfer-landing-info')).toBeNull();
    expect([box.checked, t.cta().disabled]).toEqual([false, true]);
    box.click();
    await t.until(() => !t.cta().disabled, 'button free after the tick');
  });
});

/**
 * Seam to the SDK's read of the cat's coin, through the real scanner: one
 * index gives no answer, the others do. The page shows what was read, word for
 * word from the SDK, beside an unticked box, and sends nothing before the tick
 * or after a tick for other contents.
 */
describe('Transfer: a cat coin read only in part', () => {
  const GOODS = 'Rune UNCOMMON•GOODS 2500 ⧉';
  const MORE_TO_READ = 'Not everything on this coin could be read, so there may be more on it than is named below. Try again in a moment, or confirm below.';
  const plain = (el: Element | null) => text(el)?.replace(/\u00a0/g, ' ') ?? null;
  const box = (t: Awaited<ReturnType<typeof mount>>) => t.q('transfer-consent-box') as HTMLInputElement;
  const SECOND_CAT = { catId: parseCatId('b8'.repeat(32)), number: 8 };
  const coinWith = (goods: number, ...more: { catId: typeof CAT.catId; number: number }[]) =>
    withGoods(coinAnswers(CAT, { offset: 0, cats: [{ catId: CAT.catId, number: CAT.catNumber }, ...more] }), goods);

  async function asked(unread: ReadOfCatCoin) {
    const coin = fundingCoin(200_000, 0xe7);
    const t = await mount({ coins: [coin], catCoin: 'scanner' });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    io!.setCoinAnswers(coinWith(2_500));
    io!.breakOff(readsOfCatCoin(CAT, CAT.catId)[unread]);
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'auto');
    t.component.onRecipientChange(TEST_BID_STRANGER_ADDRESS);
    await t.until(() => t.q('transfer-consent-box') !== null, 'the box');
    return t;
  }

  const TO = `the recipient (${TEST_BID_STRANGER_ADDRESS})`;
  it.each<[ReadOfCatCoin, string]>([
    ['ord', `I know that the contents of this coin could not be checked, and whatever is on it goes to ${TO}.`],
    ['cat21-ord', `I know that this coin carries ${GOODS}, that the rest of its contents could not be checked, so the cat may not be on it, and that all of it goes to ${TO}.`],
    ["the cat's own record", `I know that this coin carries ${GOODS}, that the rest of its contents could not be checked, and that all of it goes to ${TO}.`],
    ['the Esplora server', `I know that this coin carries ${GOODS}, that the rest of its contents could not be checked, and that all of it goes to ${TO}.`],
  ])('%s gives no answer: what was read stands beside an unticked box, and the wallet is asked only after the tick', async (unread, statement) => {
    const t = await asked(unread);
    expect([...t.el.querySelectorAll('[data-testid="transfer-consent-statement"]')].map(plain)).toEqual([statement]);
    expect(plain(t.q('transfer-error'))).toBe(MORE_TO_READ);
    expect([box(t).checked, t.cta().disabled]).toEqual([false, true]);
    t.cta().click();
    expect(provider!.requests).toHaveLength(0);
    box(t).click();
    await t.until(() => !t.cta().disabled, 'button free after the tick');
    t.cta().click();
    await t.until(() => provider!.requests.length > 0, 'the wallet asked to sign');
  });

  it.each<[string, ReadOfCatCoin, () => ReturnType<typeof coinWith>]>([
    ['more of a rune', 'cat21-ord', () => coinWith(2_501)],
    ['another cat', 'ord', () => coinWith(2_500, SECOND_CAT)],
    ['another cat beside the rune', 'the Esplora server', () => coinWith(2_500, SECOND_CAT)],
  ])('%s comes onto the coin after the tick (no answer from %s): the box is empty again, nothing is signed or sent', async (_what, unread, now) => {
    const t = await asked(unread);
    const first = plain(t.q('transfer-consent-statement'));
    box(t).click();
    await t.until(() => !t.cta().disabled, 'button free after the tick');
    io!.setCoinAnswers(now());
    t.cta().click();
    await t.until(() => t.q('transfer-consent-stale') !== null, 'asked again');
    expect(plain(t.q('transfer-consent-statement'))).not.toBe(first);
    expect([box(t).checked, t.cta().disabled]).toEqual([false, true]);
    expect(provider!.requests).toHaveLength(0);
    expect(io!.broadcasts).toHaveLength(0);
  });
});

/**
 * A transfer moves the whole coin, also what sits on another sat of it, so
 * the line above the list speaks of the coin. (An accepted bid takes only
 * what sits on the first sat; its page says "sat".)
 */
describe('Transfer: the list of what moves speaks of the coin', () => {
  it('an inscription on another sat, sent to the own address: listed under "this coin", no box', async () => {
    const coin = fundingCoin(200_000, 0xca);
    const inscriptionId = normalizeInscriptionId(`${'c'.repeat(64)}i0`);
    const t = await mount({
      coins: [coin],
      catCoin: (o) => {
        const cat = oneCatUtxo(o, CAT.catNumber);
        return { ...cat, assets: [...cat.assets, { kind: 'inscription', inscriptionId, number: 7, satpoint: `${o}:100`, sat: 1_000_100 }] };
      },
    });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(testWallet(), 'auto');
    await t.until(() => t.q('transfer-sat-assets') !== null, 'the list');
    const text = t.q('transfer-sat-assets')?.textContent?.replace(/\s+/g, ' ').trim();
    expect(text).toContain('Everything on this coin moves together to the recipient:');
    expect(text).toContain(inscriptionId);
    expect(t.q('transfer-consent-box')).toBeNull();
  });
});

/**
 * Seam to the SDK's spent-coin refusal (`outpoint-spent`): the SDK proves it
 * refuses, this proves the page says it and the wallet is never asked.
 */
describe('Transfer: the coin at the click', () => {
  const other = parseCatId('b8'.repeat(32));
  const shown = () => oneCatUtxo(outpointKey(CAT), CAT.catNumber);
  const secondCat = () => ({ kind: 'cat' as const, catId: other, number: 8, satpoint: `${outpointKey(CAT)}:0`, sat: 1_000_000 });
  const addCat = () => ({ ...shown(), assets: [...shown().assets, secondCat()] });
  const otherCat = () => ({ ...shown(), assets: [secondCat()] });

  it.each([
    ['another cat instead', otherCat, 'Cat #7 is not on this coin. Reload the page and choose your cat again.'],
    ['one more cat', addCat, 'The cats on this coin are not the ones shown here. Reload the page and choose your cat again.'],
  ])('carries %s than the page shows: said, button off, the wallet is not asked', async (_what, now, said) => {
    const coin = fundingCoin(200_000, 0xce);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'button free');
    provider = installFakeCat21Provider();
    const read = jest.spyOn(TestBed.inject(UtxoContentScanner), 'inspectCatUtxo').mockResolvedValue(now());
    t.cta().click();
    await t.until(() => t.q('transfer-cat-not-on-coin') !== null, 'the refusal');
    expect(read).toHaveBeenCalledWith(outpointKey(CAT));
    expect(text(t.q('transfer-cat-not-on-coin'))?.replace(/\u00a0/g, ' ')).toBe(said);
    expect(t.cta().disabled).toBe(true);
    expect(provider.requests).toHaveLength(0);
  });

  it('is another one than the page shows: said, and the wallet is not asked', async () => {
    const coin = fundingCoin(200_000, 0xcd);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    io!.setCoinAnswers(catCoinAnswers());
    const wallet = testWallet();
    for (const [name, value] of Object.entries({ catNumber: '7', catTxid: CAT.txid, catVout: String(CAT.vout) })) t.fixture.componentRef.setInput(name, value);
    t.wallets.connectedWalletSubject.next(wallet);
    t.fixture.detectChanges();
    t.http.expectOne(`${environment.ordExplorer}/address/${wallet.ordinalsAddress}`).flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    t.answerNumber();
    t.http.expectOne((r) => r.url.endsWith(`/tx/${CAT.txid}`)).flush({ txid: CAT.txid, vout: [{ value: CAT.value, scriptpubkey_address: wallet.ordinalsAddress }] });
    t.component.onRecipientChange(TEST_ORDINALS_ADDRESS);
    await t.until(() => !t.cta().disabled, 'button free');
    provider = installFakeCat21Provider();
    t.orch.setCatUtxo({ ...CAT, txid: 'd8'.repeat(32) });
    await t.until(() => !t.cta().disabled, 'button free for the other coin');
    t.cta().click();
    await t.until(() => t.q('transfer-cat-not-on-coin') !== null, 'the refusal');
    expect(text(t.q('transfer-cat-not-on-coin'))?.replace(/\u00a0/g, ' ')).toBe('Cat #7 is not on this coin. Reload the page and choose your cat again.');
    expect(t.cta().disabled).toBe(true);
    expect(provider.requests).toHaveLength(0);
  });

  it('carries the cats the page shows: the wallet is asked', async () => {
    const coin = fundingCoin(200_000, 0xcf);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'button free');
    provider = installFakeCat21Provider();
    jest.spyOn(TestBed.inject(UtxoContentScanner), 'inspectCatUtxo').mockResolvedValue(shown());
    t.cta().click();
    await t.until(() => provider!.requests.length > 0, 'the wallet request');
    expect(t.q('transfer-cat-not-on-coin')).toBeNull();
  });
});

describe('Transfer: a cat coin already spent', () => {
  it('spent after the preview: the click shows the SDK sentence, the button is off, nothing is signed or sent', async () => {
    const coin = fundingCoin(200_000, 0xc9);
    let spent = false;
    const t = await mount({ coins: [coin], catCoin: (o) => ({ ...oneCatUtxo(o, CAT.catNumber), spent }) });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'button free');
    provider = installFakeCat21Provider();
    spent = true;
    t.cta().click();
    await t.until(() => t.orch.getSnapshot().failureCode === 'outpoint-spent', 'refused as spent');
    t.fixture.detectChanges();
    expect(t.q('transfer-error')?.textContent?.trim()).toBe('This coin has already been spent, so it cannot be moved.');
    expect(t.cta().disabled).toBe(true);
    expect(provider.requests).toHaveLength(0);
    expect(io!.broadcasts).toHaveLength(0);
  });
});

describe('Transfer: a node refusal is one plain sentence above the button', () => {

  it('electrs passes on Core v30.2 "min relay fee not met": the page shows the SDK sentence, never the raw text', async () => {
    const coin = fundingCoin(30_000, 0x7c);
    const t = await mount({ coins: [coin] });
    io!.setCoinAnswers(catCoinAnswers());
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => !t.cta().disabled, 'an enabled CTA');
    // The body electrs answers for sendrawtransaction when Core refuses on
    // fee (SDK tx-failure-message.ts cites this shape).
    const raw = 'sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met, 100 < 141"}';
    io!.refuseBroadcast(raw);

    t.cta().click();
    await t.until(() => t.q('transfer-error') !== null, 'the error line');

    expect(io!.broadcasts).toHaveLength(1);
    expect(t.q('transfer-error')?.textContent?.trim()).toBe(
      'The fee rate is below what Bitcoin nodes accept right now. Nothing was sent. Raise the fee rate and try again.',
    );
    expect(t.el.textContent).not.toContain('min relay fee not met');
    expect(t.q('transfer-success')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });
});

describe('Transfer: a click before the new price lands is refused by the SDK', () => {

  it('a direct call right after a rate change shows the preview-stale sentence, signs nothing, and clears once the price lands', async () => {
    const coin = fundingCoin(30_000, 0x7d);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => !t.cta().disabled, 'an enabled CTA');

    // The button is disabled from this tick on; the call goes past it, as a
    // script or a double-fire would.
    t.component.onFeeRateChange(7);
    expect(t.component.canTransfer()).toBe(false);
    await t.component.onTransferClick();
    t.fixture.detectChanges();

    expect(provider.requests).toEqual([]);
    expect(io!.broadcasts).toEqual([]);
    expect(t.q('transfer-error')?.textContent?.trim()).toBe('The price changed while you clicked. Check the new total and try again.');
    // One message: the page's own retry hint stays away.
    expect(t.q('transfer-funding-preview-retry')).toBeNull();

    await t.until(() => t.component.canTransfer(), 'the price at 7 sat/vB');
    expect(t.q('transfer-error')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });
});

describe('Transfer: the price before a wallet is connected', () => {
  // SEAM TEST, load-bearing: the rendered page quotes the SDK's pre-connect
  // estimate above the connect button, in the SDK's estimate words.
  it('renders the estimated network fee as "You pay about" with the estimate note, above the connect button', async () => {
    const { component, el, until } = await mount({ coins: [] });
    component.onFeeRateChange(5);
    await until(() => !!el.querySelector('[data-testid="transfer-estimate-section"]'), 'estimate section');

    const est = estimateTransferBeforeConnect({ feeRatePerVbyte: 5, network: Network.Mainnet });
    expect(component.preConnectCost()).toEqual({
      totalSats: est.networkFeeSats,
      vsize: est.vsize,
      rows: [{ label: LEDGER_LABELS.networkFee, sats: est.networkFeeSats, vsize: est.vsize }],
    });
    const section = el.querySelector('[data-testid="transfer-estimate-section"]') as HTMLElement;
    expect(section.querySelector('.cost-summary')?.textContent).toContain(COST_LINE_LABELS.payEstimate);
    expect(section.querySelector('[data-testid="cost-total"]')?.textContent).toContain(formatSatAmount(est.totalSats));
    expect(section.querySelector('[data-testid="cost-estimate-note"]')?.textContent?.trim()).toBe(COST_LINE_LABELS.estimateNote);
    // The price comes first, the connect button after it.
    const cta = el.querySelector('[data-testid="transfer-cta"]') as HTMLElement;
    expect(section.compareDocumentPosition(cta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('replaces the estimate with the wallet\'s own price once connected', async () => {
    const { component, el, until, connect } = await mount({ coins: [fundingCoin(100_000, 0x41)] });
    component.onFeeRateChange(5);
    await until(() => component.preConnectCost() !== null, 'estimate');
    // The coin's content is not staged, so the verdict blocks; any settled
    // verdict means the wallet's own coins are being priced.
    await connect(testWallet(), 'expert-required');
    expect(component.preConnectCost()).toBeNull();
    expect(el.querySelector('[data-testid="transfer-estimate-section"]')).toBeNull();
    expect(el.querySelector('[data-testid="cost-estimate-note"]')).toBeNull();
  });
});

describe('Transfer: a failed holdings lookup is not an empty wallet', () => {
  // The 400 body ord.cat21.space returned for the genesis address on 2026-12-11 (text/plain).
  const TOO_MANY = 'address bc1q… has 83813 outputs, more than the limit of 10000 per request';

  it.each([
    [400, TOO_MANY, 'too-many-outputs', 'This address has more outputs than we can list at once.'],
    [503, 'busy', 'busy', 'Our ord index is busy right now.'],
    [504, 'timeout', 'busy', 'Our ord index is busy right now.'],
  ])('/address answering %s: the cat field says why, never "no cats"', async (status, body, problem, sentence) => {
    const t = await mount({ coins: [fundingCoin(30_000, 0x71)] });
    const w = testWallet();
    t.wallets.connectedWalletSubject.next(w);
    t.fixture.detectChanges();
    t.http
      .expectOne(`${environment.ordExplorer}/address/${w.ordinalsAddress}`)
      .flush(body, { status, statusText: 'Error', headers: { 'content-type': 'text/plain' } });
    await t.until(() => t.q(`transfer-holdings-error-${problem}`) !== null, `holdings notice ${problem}`);
    expect(t.q(`transfer-holdings-error-${problem}`)?.textContent).toContain(sentence);
    expect(t.q('transfer-no-cats')).toBeNull();
    expect(t.q('transfer-cat-picker')).toBeNull();
    expect(t.q('transfer-holdings-error-retry') !== null).toBe(problem === 'busy');
  });
});

describe('Transfer: the cat a link points at', () => {
  const CAT_ID = CAT.catId;
  async function openLink(catNumber: string, spentBy?: Record<string, unknown>, unreadable = false): Promise<string> {
    const m = await mount({ coins: [fundingCoin(30_000, 0xd4)] });
    io?.setCoinAnswers(coinAnswers(CAT, { offset: 0, cats: [{ catId: CAT_ID, number: Number(catNumber) }] }));
    if (spentBy) io?.setOutspend(`${CAT.txid}:${CAT.vout}`, spentBy);
    // How rbitcoin answers the outspend of a transaction it does not hold.
    if (unreadable) io?.setOutspend(`${CAT.txid}:${CAT.vout}`, 'not-found');
    const wallet = testWallet();
    m.fixture.componentRef.setInput('catNumber', catNumber);
    m.fixture.componentRef.setInput('catTxid', CAT.txid);
    m.fixture.componentRef.setInput('catVout', String(CAT.vout));
    m.wallets.connectedWalletSubject.next(wallet);
    m.fixture.detectChanges();
    m.http.expectOne(`${environment.ordExplorer}/address/${wallet.ordinalsAddress}`)
      .flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    m.answerNumber(Number(catNumber));
    m.http.expectOne((r) => r.url.endsWith(`/tx/${CAT.txid}`))
      .flush({ txid: CAT.txid, vout: [{ value: CAT.value, scriptpubkey_address: wallet.ordinalsAddress }] });
    if (spentBy) {
      await m.until(() => m.q('transfer-cat-url-spent') !== null, 'the spent coin');
      expect(m.q('transfer-cat-from-url')).toBeNull();
      expect(m.orch.getSnapshot().catUtxo).toBeNull();
      // Nothing is being checked any more, so the button names its action.
      expect(text(m.cta())).toBe('Send cat');
      expect(m.cta().disabled).toBe(true);
      return text(m.q('transfer-cat-url-spent')) ?? '';
    }
    await m.until(() => m.q('transfer-cat-from-url') !== null, 'the linked cat');
    expect(text(m.q('transfer-cat-url-unchecked'))).toBe(unreadable ? 'We could not check this coin just now.' : null);
    return text(m.q('transfer-cat-from-url')) ?? '';
  }

  it('names the number the link carries, once the coin says the same', async () => {
    expect((await openLink('7')).replace(/\u00a0/g, ' ')).toMatch(/^Cat #7, at c7c7/);
  });

  it('shows the picture of the cat beside its number', async () => {
    await openLink('7');
    expect(document.querySelector('[data-testid="transfer-cat-image"]')?.getAttribute('src')).toMatch(/\/cat\/7\/image\.svg$/);
  });

  it('the Genesis Cat, number 0 in the link, keeps its number', async () => {
    expect((await openLink('0')).replace(/\u00a0/g, ' ')).toMatch(/^Cat #0, at c7c7/);
  });

  it('a coin that cannot be read keeps the number of the link, and is said to be unchecked', async () => {
    expect((await openLink('7', undefined, true)).replace(/\u00a0/g, ' ')).toMatch(/^Cat #7, at c7c7/);
  });

  it.each([
    ['the linked coin', false],
    ['only another coin', true],
  ])('once the SDK asks to confirm %s as unchecked, the page says it no second time about that coin', async (_which, other) => {
    const coin = fundingCoin(200_000, 0xd5);
    const m = await mount({ coins: [coin], catCoin: () => { throw new Error('outspend HTTP 404'); } });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    io!.setCoinAnswers(coinAnswers(CAT, { offset: 0 }));
    io!.setOutspend(`${CAT.txid}:${CAT.vout}`, 'not-found');
    const wallet = testWallet();
    m.fixture.componentRef.setInput('catNumber', '7');
    m.fixture.componentRef.setInput('catTxid', CAT.txid);
    m.fixture.componentRef.setInput('catVout', String(CAT.vout));
    m.wallets.connectedWalletSubject.next(wallet);
    m.fixture.detectChanges();
    m.http.expectOne(`${environment.ordExplorer}/address/${wallet.ordinalsAddress}`)
      .flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    m.answerNumber();
    m.http.expectOne((r) => r.url.endsWith(`/tx/${CAT.txid}`))
      .flush({ txid: CAT.txid, vout: [{ value: CAT.value, scriptpubkey_address: wallet.ordinalsAddress }] });
    await m.until(() => m.q('transfer-cat-url-unchecked') !== null, 'unchecked, before a recipient is there');

    m.component.onRecipientChange(TEST_BID_STRANGER_ADDRESS);
    await m.until(() => m.component.assetConsentRequest()?.unchecked != null, 'the confirmation');
    if (other) {
      m.component['snap'].update((snap) => ({ ...snap, assetConsentRequest: { ...snap.assetConsentRequest!, outpoint: outpointKey(coin) } }));
    }
    m.fixture.detectChanges();
    expect(m.q('transfer-consent')).not.toBeNull();
    expect(m.q('transfer-cat-url-unchecked') !== null).toBe(other);
  });

  it.each([[503, 'transfer-cat-url-failed'], [404, 'transfer-cat-url-notfound']])('its transaction answers %i: the page says %s, and nothing is sent', async (status, shown) => {
    const m = await mount({ coins: [fundingCoin(30_000, 0xd4)] });
    io?.setCoinAnswers(coinAnswers(CAT, { offset: 0, cats: [{ catId: CAT_ID, number: 7 }] }));
    const wallet = testWallet();
    m.fixture.componentRef.setInput('catNumber', '7');
    m.fixture.componentRef.setInput('catTxid', CAT.txid);
    m.fixture.componentRef.setInput('catVout', String(CAT.vout));
    m.wallets.connectedWalletSubject.next(wallet);
    m.fixture.detectChanges();
    m.http.expectOne(`${environment.ordExplorer}/address/${wallet.ordinalsAddress}`)
      .flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    m.answerNumber();
    const askedTx = () => m.http.expectOne((r) => r.url.endsWith(`/tx/${CAT.txid}`));
    askedTx().flush('no answer', { status, statusText: 'Error' });
    await m.until(() => m.q(shown) !== null, shown);
    expect(['transfer-cat-url-failed', 'transfer-cat-url-notfound', 'transfer-cat-from-url'].filter((id) => m.q(id))).toEqual([shown]);
    expect(m.orch.getSnapshot().catUtxo).toBeNull();
    expect(m.cta().disabled).toBe(true);
    if (status === 404) return;
    expect(text(m.q(shown))).toMatch(/^We could not check c7c7.* just now\. Try again$/);

    (m.q('transfer-cat-url-retry') as HTMLButtonElement).click();
    m.fixture.detectChanges();
    askedTx().flush({ txid: CAT.txid, vout: [{ value: CAT.value, scriptpubkey_address: wallet.ordinalsAddress }] });
    await m.until(() => m.q('transfer-cat-from-url') !== null, 'the linked cat after a second try');
    expect(m.q(shown)).toBeNull();
  });

  it('a cat number the coin does not carry: the page says so, sends nothing and offers the own cats', async () => {
    const m = await mount({ coins: [fundingCoin(30_000, 0xd4)] });
    io?.setCoinAnswers(coinAnswers(CAT, { offset: 0, cats: [{ catId: CAT_ID, number: 7 }] }));
    const wallet = testWallet();
    for (const [name, value] of Object.entries({ catNumber: '4242', catTxid: CAT.txid, catVout: String(CAT.vout) })) m.fixture.componentRef.setInput(name, value);
    m.wallets.connectedWalletSubject.next(wallet);
    m.fixture.detectChanges();
    m.http.expectOne(`${environment.ordExplorer}/address/${wallet.ordinalsAddress}`).flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    m.answerNumber(4242);
    m.http.expectOne((r) => r.url.endsWith(`/tx/${CAT.txid}`)).flush({ txid: CAT.txid, vout: [{ value: CAT.value, scriptpubkey_address: wallet.ordinalsAddress }] });
    await m.until(() => m.q('transfer-cat-url-other-cat') !== null, 'the refusal');
    expect(text(m.q('transfer-cat-url-other-cat'))?.replace(/\u00a0/g, ' ')).toMatch(/^This link says Cat #4242, but that cat is not on c7c7.*:0\. Choose one of your cats$/);
    expect(m.q('transfer-choose-own-cat')?.getAttribute('href')).toBe('/dashboard/transfer');
    expect(m.q('transfer-cat-from-url')).toBeNull();
    expect(m.orch.getSnapshot().catUtxo).toBeNull();
    expect([text(m.cta()), m.cta().disabled]).toEqual(['Send cat', true]);
  });

  it.each([
    ['a number that is none', { catNumber: '7x', catTxid: CAT.txid, catVout: '0' }],
    ['a number that is none, without a coin', { catNumber: '7x' }],
    ['a txid that is none', { catNumber: '7', catTxid: 'c7c7', catVout: '0' }],
    ['a vout that is none', { catNumber: '7', catTxid: CAT.txid, catVout: '0x' }],
    ['a txid without a vout', { catNumber: '7', catTxid: CAT.txid }],
    ['a txid without a vout and without a number', { catTxid: CAT.txid }],
    ['an empty number', { catNumber: '', catTxid: CAT.txid, catVout: '0' }],
    ['two numbers', { catNumber: ['7', '7'], catTxid: CAT.txid, catVout: '0' }],
    ['two txids', { catNumber: '7', catTxid: [CAT.txid, CAT.txid], catVout: '0' }],
    ['two vouts', { catNumber: '7', catTxid: CAT.txid, catVout: ['0', '0'] }],
  ])('a link with %s is not followed, with and without a wallet', async (_what, params) => {
    const m = await mount({ coins: [fundingCoin(30_000, 0xd4)] });
    for (const [name, value] of Object.entries(params)) m.fixture.componentRef.setInput(name, value);
    m.fixture.detectChanges();
    const said = 'This link is damaged, so it does not say which cat to send. Choose one of your cats';
    expect(text(m.q('transfer-link-unreadable'))).toBe(said);
    m.wallets.connectedWalletSubject.next(testWallet());
    m.fixture.detectChanges();
    expect(text(m.q('transfer-link-unreadable'))).toBe(said);
    m.http.expectNone((r) => r.url.includes('/tx/'));
    expect(m.orch.getSnapshot().catUtxo).toBeNull();
    expect([text(m.cta()), m.cta().disabled]).toEqual(['Send cat', true]);
  });

  it('every cat on the linked coin is listed, before a recipient is typed', async () => {
    const m = await mount({ coins: [fundingCoin(30_000, 0xd4)] });
    io?.setCoinAnswers(coinAnswers(CAT, { offset: 0, cats: [{ catId: CAT_ID, number: 7 }, { catId: parseCatId('b8'.repeat(32)), number: 4242 }] }));
    const wallet = testWallet();
    for (const [name, value] of Object.entries({ catNumber: '7', catTxid: CAT.txid, catVout: String(CAT.vout) })) m.fixture.componentRef.setInput(name, value);
    m.wallets.connectedWalletSubject.next(wallet);
    m.fixture.detectChanges();
    m.http.expectOne(`${environment.ordExplorer}/address/${wallet.ordinalsAddress}`).flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    m.answerNumber();
    m.http.expectOne((r) => r.url.endsWith(`/tx/${CAT.txid}`)).flush({ txid: CAT.txid, vout: [{ value: CAT.value, scriptpubkey_address: wallet.ordinalsAddress }] });
    await m.until(() => m.q('transfer-sat-assets') !== null, 'the list');
    expect([...m.el.querySelectorAll('[data-testid="transfer-sat-asset-cat"] a')].map((a) => a.getAttribute('href')).sort()).toEqual(['/cat/4242', '/cat/7']);
  });

  it('the own cats cannot be listed: the linked coin is still shown', async () => {
    const m = await mount({ coins: [fundingCoin(30_000, 0xd4)] });
    io?.setCoinAnswers(coinAnswers(CAT, { offset: 0, cats: [{ catId: CAT_ID, number: 7 }] }));
    const wallet = testWallet();
    for (const [name, value] of Object.entries({ catNumber: '7', catTxid: CAT.txid, catVout: String(CAT.vout) })) m.fixture.componentRef.setInput(name, value);
    m.wallets.connectedWalletSubject.next(wallet);
    m.fixture.detectChanges();
    m.http.expectOne(`${environment.ordExplorer}/address/${wallet.ordinalsAddress}`).flush('busy', { status: 503, statusText: 'Error' });
    m.answerNumber();
    m.http.expectOne((r) => r.url.endsWith(`/tx/${CAT.txid}`)).flush({ txid: CAT.txid, vout: [{ value: CAT.value, scriptpubkey_address: wallet.ordinalsAddress }] });
    await m.until(() => m.orch.getSnapshot().catUtxo !== null, 'the cat to send');
    expect(m.orch.getSnapshot().catUtxo).toMatchObject({ catNumber: 7, txid: CAT.txid, vout: CAT.vout });
    expect(text(m.q('transfer-cat-from-url'))?.replace(/\u00a0/g, ' ')).toMatch(/^Cat #7, at c7c7/);
  });

  it.each([['the mempool', OUTSPEND_ANSWERS.mempool], ['a block', OUTSPEND_ANSWERS.block]])(
    'a coin spent in %s is not called your cat, and never reaches the transfer',
    async (_where, spentBy) => {
      expect(await openLink('7', spentBy)).toBe('This coin has already been spent, so it cannot be moved.');
    },
  );
});

describe('Transfer: a wallet that does not answer', () => {
  it('the SDK sentence stands before the button', async () => {
    const coin = fundingCoin(200_000, 0xd9);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await m.connect(testWallet(), 'auto');
    const wallet = silentWallet();
    m.fixture.detectChanges();
    expectWaitingBefore(m.el, m.cta());
    await wallet.answer();
  });

  it('while the wallet is asked, the page holds and says that only the wallet can cancel', async () => {
    const coin = fundingCoin(200_000, 0xd9);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await m.connect(testWallet(), 'auto');
    expect(m.component.askingWallet()).toBe(false);
    m.component['snap'].update((snap) => ({ ...snap, state: 'transferring' }));
    m.fixture.detectChanges();
    expect(m.component.askingWallet()).toBe(true);
    expect(m.el.querySelector('[data-testid="wallet-asked"]')?.textContent?.trim()).toBe(ASKED_TEXT);
  });
});

/** Another account of the same wallet: only the address the cats sit on differs. */
const OTHER_ACCOUNT = testWallet({ ordinalsAddress: TEST_PAYMENT_ADDRESS });

/** The page has asked the wallet, and the wallet keeps every request open. */
async function askedPage() {
  const coin = fundingCoin(200_000, 0xd9);
  const m = await mount({ coins: [coin] });
  io!.setOutput(outpointKey(coin), cleanOutputFixture());
  provider = installFakeCat21Provider();
  const sign = provider.hold();
  await m.connect(testWallet(), 'auto');
  await m.until(() => !m.cta().disabled, 'an enabled button');
  m.cta().click();
  await m.until(() => provider!.requests.length === 1, 'the wallet asked');
  const settle = async () => {
    for (let i = 0; i < 20; i++) { m.fixture.detectChanges(); await new Promise((r) => setTimeout(r, 0)); }
    m.fixture.detectChanges();
  };
  const page: AskedPage = {
    el: m.el, settle, sign, errorId: 'transfer-error',
    requests: () => provider!.requests.length,
    cta: m.cta,
    refill: async () => {
      await settle();
      m.orch.setCatUtxo(CAT);
      m.component.onRecipientChange(TEST_ORDINALS_ADDRESS);
      await m.until(() => m.cta() !== null && !m.cta().disabled, 'an enabled button');
    },
    changeWallet: (w) => m.wallets.connectedWalletSubject.next(w),
    askingWallet: () => m.component.askingWallet(),
  };
  return { m, page };
}

describe('Transfer: the wallet leaves while it is asked to sign', () => {
  it.each([
    ['disconnected, then "Stop waiting"', null, 'stop', REQUEST_LEFT_OPEN.disconnected],
    ['disconnected, then a late signature', null, 'late signature', REQUEST_LEFT_OPEN.disconnected],
    ['switched to another account, then "Stop waiting"', OTHER_ACCOUNT, 'stop', REQUEST_LEFT_OPEN.switched],
  ] as const)('%s', async (_what, now, end, open) => {
    const { page } = await askedPage();
    await expectWalletLeft(page, now, end, { open, ended: WALLET_LEFT });
    expect(io!.broadcasts).toEqual([]);
  });

  it.each(WALLET_GONE_ORDERS)('the wallet does not know this site any more, the page hears it %s: the sentence stands without a wallet', async (heard) => {
    const { page } = await askedPage();
    await expectNotConnected(page, () => provider!.refuseHeld(CAT21_WALLET_NOT_CONNECTED), heard, testWallet());
    expect(io!.broadcasts).toEqual([]);
  });

  it.each([['the same wallet', testWallet()], ['another account', OTHER_ACCOUNT]])('%s connected again while the request is open: no second request', async (_who, now) => {
    const { page } = await askedPage();
    await expectNoSecondRequest(page, now);
  });

  it('declined in the wallet: the button works again, and the second try goes through', async () => {
    const { page } = await askedPage();
    await expectDeclinedThenSigned(page, () => provider!.refuseHeld(CAT21_WALLET_USER_REJECTION), () => io!.broadcasts.length);
  });

  it('the old signature arrives while a new request is open: only the new one counts', async () => {
    const { page } = await askedPage();
    await expectOnlyTheNewSignatureCounts(page, testWallet(), () => io!.broadcasts.length);
  });
});

/** The SDK's sentence while only the change of an own transaction could pay. */
const WAIT_FOR_BLOCK = 'A transaction you sent from this page is not confirmed yet, and your other coins do not cover this one. Wait for the next block, then try again.';

describe('Transfer: a second transfer uses the coins the wallet has now', () => {
  let small: TxnOutput;
  let large: TxnOutput;
  beforeEach(() => { small = fundingCoin(30_000, 0x83); large = fundingCoin(60_000, 0x84); });
  const spent = (i: number): string[] => {
    const tx = btc.Transaction.fromRaw(hex.decode(io!.broadcasts[i]!), { allowUnknownOutputs: true });
    return Array.from({ length: tx.inputsLength }, (_, n) => `${hex.encode(tx.getInput(n).txid!)}:${tx.getInput(n).index}`);
  };

  /** One transfer is clicked; from then on the server names only `large`. */
  async function firstTransfer(end: 'transfer-success' | 'unsure-send') {
    const t = await mount({ coins: [small, large] });
    for (const coin of [small, large]) io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'an enabled button');
    if (end === 'unsure-send') io!.refuseBroadcast('<html>502 Bad Gateway</html>', 502);
    t.cta().click();
    await t.until(() => t.q(end) !== null, end);
    expect(spent(0)).toEqual([outpointKey(CAT), outpointKey(small)]);
    io!.setUtxos(TEST_PAYMENT_ADDRESS, [large]);
    return { ...t, read: jest.spyOn(TestBed.inject(Cat21Service), 'getUtxos') };
  }
  /** The page's fields filled for the next transfer; the fee rate is set by the page itself. */
  const fill = (t: Awaited<ReturnType<typeof firstTransfer>>, cat = CAT): void => {
    t.orch.setCatUtxo(cat);
    t.component.onRecipientChange(TEST_ORDINALS_ADDRESS);
  };
  /** Another coin with a cat, for the transfer after one that went out. */
  const nextCat = () => ({ ...CAT, txid: txidOfThisTest(0xc8) });

  it('the button waits until they are read, then the transfer spends one of them', async () => {
    const t = await firstTransfer('transfer-success');
    const answer = new Subject<TxnOutput[]>();
    t.read.mockReturnValueOnce(answer);
    t.component.onResetClick();
    const next = nextCat();
    fill(t, next);
    await t.until(() => t.cta() !== null, 'the form');
    await new Promise((r) => setTimeout(r, 50));
    t.fixture.detectChanges();
    expect(t.read).toHaveBeenCalledTimes(1);
    expect(t.cta().disabled).toBe(true);

    answer.next([large]);
    answer.complete();
    await t.until(() => !t.cta().disabled, 'an enabled button');
    t.cta().click();
    await t.until(() => t.q('transfer-success') !== null, 'the second transfer');
    expect(spent(1)).toEqual([outpointKey(next), outpointKey(large)]);
  });

  it('the server still lists the coin that paid the first: the second is paid by the other one', async () => {
    const t = await firstTransfer('transfer-success');
    io!.setUtxos(TEST_PAYMENT_ADDRESS, [small, large]);
    t.component.onResetClick();
    const next = nextCat();
    fill(t, next);
    await t.until(() => t.cta() !== null && !t.cta().disabled, 'an enabled button');
    t.cta().click();
    await t.until(() => t.q('transfer-success') !== null, 'the second transfer');
    expect(spent(1)).toEqual([outpointKey(next), outpointKey(large)]);
  });

  it('the change of the first transfer is all there is: the page says to wait for the block, and the button is off', async () => {
    const t = await firstTransfer('transfer-success');
    io!.setUtxos(TEST_PAYMENT_ADDRESS, [small]);
    t.component.onResetClick();
    fill(t, nextCat());
    await t.until(() => t.q('transfer-insufficient') !== null, 'the sentence');
    expect(text(t.q('transfer-insufficient'))).toBe(WAIT_FOR_BLOCK);
    expect(t.cta().disabled).toBe(true);
    expect(io!.broadcasts).toHaveLength(1);
  });

  it('the cat of the first transfer is not sent again while the indexes still call its coin free', async () => {
    const t = await firstTransfer('transfer-success');
    t.component.onResetClick();
    fill(t);
    await t.until(() => t.orch.getSnapshot().failureCode === 'outpoint-spent', 'the refusal');
    t.fixture.detectChanges();
    expect(t.el.textContent).toContain('This coin has already been spent, so it cannot be moved.');
    expect(t.cta().disabled).toBe(true);
    expect(provider!.requests).toHaveLength(1);
  });

  it('starting over after an unclear answer keeps the coin of the first transfer', async () => {
    const t = await firstTransfer('unsure-send');
    t.component.onResetClick();
    fill(t);
    await t.until(() => t.cta() !== null && !t.cta().disabled, 'an enabled button');
    expect(t.read).not.toHaveBeenCalled();
    t.cta().click();
    await t.until(() => io!.broadcasts.length === 2, 'the second transfer');
    expect(spent(1)).toEqual([outpointKey(CAT), outpointKey(small)]);
  });
});

/** As on the mint page: a second signature could send the cat twice, so no button until the node answered. */
describe('Transfer: a send without a clear answer', () => {
  it("names the transaction and offers no button, not even once the wallet's coins are read again", async () => {
    const coin = fundingCoin(30_000, 0x7b);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'an enabled button');
    io!.refuseBroadcast('<html>502 Bad Gateway</html>', 502);
    t.cta().click();
    await t.until(() => t.q('unsure-send') !== null, 'the notice');
    const txid = btc.Transaction.fromRaw(hex.decode(io!.broadcasts[0]!), { allowUnknownOutputs: true }).id;
    expect(text(t.q('unsure-send-txid'))).toBe(txid);
    expect(t.q('transfer-error')).toBeNull();
    await t.orch.refreshUtxos();
    await t.until(() => t.orch.getSnapshot().previewUpToDate, 'a new price');
    expect(t.orch.getSnapshot()).toMatchObject({ state: 'error', failureCode: 'broadcast-outcome-unknown' });
    expect(t.cta()).toBeNull();
    expect(t.component.canTransfer()).toBe(false);
  });

  it('the wallet disconnects afterwards: the page still says that the transfer may be out', async () => {
    const coin = fundingCoin(30_000, 0x7d);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'auto');
    await t.until(() => !t.cta().disabled, 'an enabled button');
    io!.refuseBroadcast('<html>502 Bad Gateway</html>', 502);
    t.cta().click();
    await t.until(() => t.q('unsure-send') !== null, 'the notice');
    t.wallets.connectedWalletSubject.next(null);
    await t.until(() => t.q('wallet-left') !== null, 'the sentence without a wallet');
    expect(text(t.q('wallet-left'))).toContain(BROADCAST_OUTCOME_UNKNOWN_LEAD);
  });

  it('leaves no decision about the coin on the page', async () => {
    const coin = fundingCoin(30_000, 0x7c);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), inscribedOutputFixture(INSCRIPTION_ID));
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => !t.cta().disabled, 'an enabled button');
    expect(t.q('transfer-asset-notice')).not.toBeNull();
    io!.refuseBroadcast('<html>502 Bad Gateway</html>', 502);
    t.cta().click();
    await t.until(() => t.q('unsure-send') !== null, 'the notice');
    expect(t.component.spentNotice()).not.toBeNull();
    expect(t.q('transfer-asset-notice')).toBeNull();
  });
});

/** The node refuses the first try for its fee, which is an answer: nothing was sent. */
describe('Transfer: refused for its fee, then sent with a higher one', () => {
  it('the button is off until the fee is raised, then the second click sends', async () => {
    const coin = fundingCoin(200_000, 0x6e);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await m.connect(testWallet(), 'auto');
    await m.until(() => !m.cta().disabled, 'an enabled button');
    const change = (hexTx: string) => {
      const tx = btc.Transaction.fromRaw(hex.decode(hexTx), { allowUnknownOutputs: true });
      return Number(tx.getOutput(tx.outputsLength - 1).amount);
    };

    io!.refuseBroadcast('sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met, 100 < 141"}');
    m.cta().click();
    await m.until(() => m.q('transfer-error') !== null, 'the refusal');
    expect(text(m.q('transfer-error'))).toContain('Nothing was sent. Raise the fee rate and try again.');
    expect(m.cta().disabled).toBe(true);

    io!.acceptBroadcasts();
    const rate = m.q('fees-picker-manual-input') as HTMLInputElement;
    rate.value = '40';
    rate.dispatchEvent(new Event('input'));
    await m.until(() => !m.cta().disabled, 'an enabled button after the fee was raised');
    expect(m.q('transfer-error')).toBeNull();

    m.cta().click();
    await m.until(() => m.q('transfer-success') !== null, 'the success view');
    expect(io!.broadcasts).toHaveLength(2);
    expect(provider.requests).toHaveLength(2);
    expect(change(io!.broadcasts[1]!)).toBeLessThan(change(io!.broadcasts[0]!));
  });
});

describe('Transfer: a send without a clear answer stays on the page after its form is gone', () => {
  async function unclear() {
    const coin = fundingCoin(30_000, 0x7e);
    const cat = { ...CAT, txid: txidOfThisTest(0xca) };
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'auto');
    t.orch.setCatUtxo(cat);
    await t.until(() => !t.cta().disabled, 'an enabled button');
    io!.refuseBroadcast('<html>502 Bad Gateway</html>', 502);
    t.cta().click();
    await t.until(() => t.q('unsure-send') !== null, 'the notice of the form');
    return { ...t, cat };
  }

  it('another wallet state and another view leave the note, closing it takes it away', async () => {
    const t = await unclear();
    await expectNoteOutlivesForm(t.fixture, t.wallets, io!.broadcasts[0]!);
  });

  it('choosing the same cat again says that it may be on its way, another cat does not', async () => {
    const t = await unclear();
    t.component.onResetClick();
    t.orch.setCatUtxo(t.cat);
    t.component.onRecipientChange(TEST_ORDINALS_ADDRESS);
    await t.until(() => t.q('transfer-already-sent') !== null, 'the sentence');
    expect(text(t.q('transfer-already-sent'))).toBe('This page already sent this cat, or may have. Read the note at the top of the page first.');
    t.orch.setCatUtxo({ ...t.cat, txid: txidOfThisTest(0xcb) });
    await t.until(() => t.q('transfer-already-sent') === null, 'no sentence for another cat');
  });
});

/** The wait is outside the form: nothing in it could be changed to make the next try work. */
describe('Transfer: refused because too many transactions wait for a block', () => {
  it('the sentence stands there, the button stays on, and the next click sends', async () => {
    const coin = fundingCoin(200_000, 0x6f);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await m.connect(testWallet(), 'auto');
    await m.until(() => !m.cta().disabled, 'an enabled button');

    io!.refuseBroadcast(TOO_LONG_CHAIN);
    m.cta().click();
    await m.until(() => m.q('transfer-error') !== null, 'the refusal');
    expect(text(m.q('transfer-error'))).toContain(WAIT_FOR_ONE);
    expect(m.q('unsure-send')).toBeNull();
    expect(m.cta().disabled).toBe(false);

    io!.acceptBroadcasts();
    m.cta().click();
    await m.until(() => m.q('transfer-success') !== null, 'the success view');
    expect(io!.broadcasts).toHaveLength(2);
  });
});
