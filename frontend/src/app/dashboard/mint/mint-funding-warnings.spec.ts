/**
 * @test-kind unit
 * Real:   Mint component with its real template and children (FeesPicker, UtxoPicker, FundingAssetList,
 *         SingleAddressNote, WalletConnect); the SDK Cat21MintOrchestrator on the production port wiring
 *         (cat21OrchestratorPorts, 'derive'), the SDK Cat21Service and UtxoContentScanner, recommendFunding
 * Faked:  fetch (testing/funding-fetch.fixtures): electrs' UTXO list (fundingCoin rows built on electrsConfirmedUtxoFixture, ordpool-sdk/testing), the fee tiers
 *         (preciseFeesFixture, ordpool-sdk) and ord + cat21-ord /output and /inscription (coinAnswers over the SDK's builtCoinAnswers,
 *         notIndexedOutputFixture, cleanOutputFixture, ordpool-sdk)
 *         unnamed-assets only: the orchestrator's scan port answers a bare 'has-assets' (ContentScanPort shape),
 *         the answer a cat-only port gives
 *         the broadcast (POST /api/tx, answered with the txid as esplora does)
 *         window.Cat21Provider (the wallet API) -> installFakeCat21Provider, signing with the test wallet's keys
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         HttpClient -> HttpTestingController (PriceService and the wallet-connect services; nothing answered)
 * Proves: each expert-required cause renders its own warning (named assets listed and linked, unnamed assets,
 *         unknown content with a working Retry scan), the mint CTA stays disabled, and no coin carries the
 *         recommended star; a separate-address wallet whose only cover is unnamed or unchecked gets that warning
 *         and a disabled CTA, never a notice; the asset notice names the coin and keeps the CTA enabled with the star;
 *         a mint that reaches the orchestrator on expert-required is refused with a FundingBlockedError whose cause
 *         and coin are the ones the warning shows, and signs nothing; on the notice the CTA mints with that coin;
 *         with ords that never answer the warning stands within one wait, a coin nobody asked about is told as unchecked
 *         and needs its box, and the page does not start the check again by itself
 */
import { jest, describe, it, expect, afterEach, beforeEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { firstValueFrom, Subject } from 'rxjs';
import { By } from '@angular/platform-browser';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';

import { BROADCAST_OUTCOME_UNKNOWN_LEAD, Cat21MintOrchestrator, cat21OrdKeyOfCat, Cat21Service, ContentScanPort, isFundingBlockedError, keepNumbersOnOneLine, LEDGER_LABELS, Network, outpointKey, parseCatId, REQUEST_LEFT_OPEN, shortenIdentifier, TxnOutput, UtxoContentScanner, WALLET_LEFT, WalletInfo, WalletService } from 'ordpool-sdk';

import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';
import { cat21OrchestratorPorts } from '../../shared/cat21-orchestrator-ports';
import { walletHistory } from '../../shared/wallet-history';
import { UnsureSendNotice } from '../../shared/unsure-send/unsure-send';
import { Mint } from './mint';
import { ASKED_TEXT, AskedPage, expectDeclinedThenSigned, expectNoSecondRequest, expectNotConnected, expectOnlyTheNewSignatureCounts, expectWaitingBefore, expectWalletLeft, silentWallet, WALLET_GONE_ORDERS } from '../../testing/silent-wallet';
import { FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, coinAnswers, installFundingFetch } from '../../testing/funding-fetch.fixtures';
import { WalletServiceStub } from '../../testing/wallet.fixtures';
import {
  TEST_PAYMENT_ADDRESS,
  fundingCoin,
  CAT21_WALLET_NOT_CONNECTED,
  CAT21_WALLET_USER_REJECTION,
  installFakeCat21Provider,
  oneAddressTestWallet,
  testWallet,
} from '../../testing/test-wallet.fixtures';
import { shortId, expectShortId, expectInscriptionLine } from '../../testing/short-id';
import { textOf } from '../../testing/rendered-line';
import { inscriptionIds, openCounts } from '../../testing/counted-assets';
import { OUTSPEND_ANSWERS, cleanOutputFixture, notIndexedOutputFixture } from 'ordpool-sdk/testing';
import { memoryHistory, quietOpenSends } from '../../testing/orchestrator-ports.fixtures';
import { openSends } from '../../shared/open-sends/open-sends.service';
import { TOO_LONG_CHAIN, WAIT_FOR_ONE } from '../../testing/refusals';
import { expectNoteOutlivesForm } from '../../testing/open-sends-note';

const INSCRIPTION_ID = `${'e'.repeat(64)}i0`;

/** Collapse template whitespace so a sentence compares as one line. */
const text = (el: Element | null): string | null => el?.textContent?.replace(/\s+/g, ' ').trim() ?? null;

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

/**
 * Mount the mint page. `scan: 'scanner'` wires the orchestrator's scan port to
 * the page's own UtxoContentScanner (one instance, so badges and verdict agree);
 * `scan: 'bare-has-assets'` wires a port that answers `'has-assets'` and names
 * nothing.
 */
async function mount(opts: { coins: TxnOutput[]; scan?: 'scanner' | 'bare-has-assets'; palindromes?: 'on' }) {
  io = installFundingFetch();
  // With palindromes 'on' the scan counts rare palindrome sats (SDK consumer note 7);
  // the captured regtest coin of cleanOutputFixture holds one, sat 664999999466.
  const config = opts.palindromes === 'on'
    ? { ...FUNDING_TEST_CONFIG, contentScan: { network: Network.Regtest, rarePalindromes: 'on' as const } }
    : FUNDING_TEST_CONFIG;
  io.setUtxos(TEST_PAYMENT_ADDRESS, opts.coins);
  const cat21 = new Cat21Service(FUNDING_TEST_SERVICE_CONFIG, Network.Mainnet);
  const scanner = new UtxoContentScanner(config);
  const bareHasAssets: ContentScanPort = { classify: async () => 'has-assets' };
  const history = memoryHistory();
  const sends = quietOpenSends();
  const orch = new Cat21MintOrchestrator({
    openSends: sends,
    ...cat21OrchestratorPorts(cat21, config, Network.Mainnet, 'derive'),
    history,
    scan: opts.scan === 'bare-has-assets' ? bareHasAssets : scanner,
  });
  const wallets = new WalletServiceStub();

  await TestBed.configureTestingModule({
    imports: [Mint],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: cat21Config, useValue: config },
      { provide: bitcoinNetwork, useValue: Network.Mainnet },
      { provide: Cat21Service, useValue: cat21 },
      { provide: UtxoContentScanner, useValue: scanner },
      { provide: WalletService, useValue: wallets },
      { provide: Cat21MintOrchestrator, useValue: orch },
      { provide: openSends, useValue: sends },
      { provide: walletHistory, useValue: history },
    ],
  }).compileComponents();

  const fixture: ComponentFixture<Mint> = TestBed.createComponent(Mint);
  const el: HTMLElement = fixture.nativeElement;
  fixture.detectChanges();

  /** Flush effects, fetches and change detection until `done()` holds; fails loudly instead of hanging. */
  async function until(done: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + UNTIL_MS;
    for (;;) {
      fixture.detectChanges();
      if (done()) return;
      if (Date.now() >= deadline) break; // after the look, so a slow machine's last state still counts
      await new Promise((r) => setTimeout(r, 0));
    }
    const s = orch.getSnapshot();
    throw new Error(`never reached: ${what} (status ${fixture.componentInstance.debugFunding().status}, state ${s.state}, SDK: ${s.userMessage ?? "none"} | ${s.errorMessage ?? "none"})`);
  }

  /** Connect `w` and wait for the SDK's verdict at the seeded fee rate. */
  async function connect(w: WalletInfo, status: string): Promise<void> {
    wallets.connectedWalletSubject.next(w);
    await until(() => fixture.componentInstance.debugFunding().status === status, `funding status ${status}`);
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
  const cta = () => q('mint-btn') as HTMLButtonElement;
  const star = () => (openList(), el).querySelector('[data-testid="utxo-recommended"]');

  /**
   * The checkbox the SDK asks for before it spends a picked coin it could not
   * fully check (`funding-sat-unconfirmed`): the SDK's sentence above it, one
   * unticked box with the SDK's statements, the button off until it is ticked.
   * Ticks it, the way a person does, and returns the statements, one per line.
   */
  async function confirmPickedCoin(): Promise<string> {
    await until(() => q('mint-consent-box') !== null, 'the checkbox for the picked coin');
    expect(text(q('mint-consent-reason'))).toMatch(/Confirm it below to use this coin\.$/);
    expect(q('mint-consent-reason')?.getAttribute('role')).toBe('status');
    const box = q('mint-consent-box') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(cta().disabled).toBe(true);
    const statements = [...el.querySelectorAll('[data-testid="mint-consent-statement"]')].map(text);
    expect(el.querySelectorAll('[data-testid="mint-consent-box"]')).toHaveLength(1);
    box.click();
    fixture.detectChanges();
    return statements.join('\n');
  }

  return { fixture, el, orch, wallets, history, until, connect, q, cta, star, openList, confirmPickedCoin };
}

/** The SDK's statement for a picked coin whose content could not be checked. */
const UNCHECKED_COIN_STATEMENT = 'I know that the contents of this coin could not be checked, and whatever is on it goes to the miner as fee, where it is lost.';

describe('Mint: the expert-required warning names its cause', () => {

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
    expect(m.q('mint-funding-expert-required')?.getAttribute('data-cause')).toBe('many-assets');
    const line = m.q('mint-funding-expert-required-inscription') as HTMLDetailsElement;
    expect(line.querySelector('summary')?.textContent).toBe('12\u00a0inscriptions');
    line.open = true;
    line.dispatchEvent(new Event('toggle'));
    m.fixture.detectChanges();
    expect([...line.querySelectorAll('a')].map((a) => a.getAttribute('title')).sort()).toEqual(ids);
    expect(m.q('mint-asset-notice')).toBeNull();
  });

  // The SDK's sentence with the amount and the address, nothing of our own beside it.
  it('nothing covers: the SDK\'s sentence, word for word, and the button off', async () => {
    const coin = fundingCoin(700, 0xd3);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin));
    await m.connect(testWallet(), 'insufficient');
    await m.until(() => m.orch.getSnapshot().insufficientFunds !== null, 'the SDK names the shortfall');
    const shortfall = m.orch.getSnapshot().insufficientFunds;
    expect(shortfall?.kind).toBe('too-little');
    expect(shortfall?.requiredSats).toBeGreaterThan(700);
    await m.until(() => m.q('mint-no-utxos') !== null, 'the shortfall sentence');
    expect(m.q('mint-no-utxos')?.querySelector('[data-testid="insufficient-funds-message"]')?.textContent).toBe(shortfall?.userMessage);
    expect(shortfall?.userMessage).toContain(TEST_PAYMENT_ADDRESS);
    expect(m.cta().disabled).toBe(true);
  });

  it('named-assets (one-address wallet, inscribed coin): the warning lists the inscription, linked', async () => {
    const coin = fundingCoin(30_000, 0x61);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await m.connect(oneAddressTestWallet(), 'expert-required');

    const warning = m.q('mint-funding-expert-required');
    expect(warning?.getAttribute('data-cause')).toBe('named-assets');
    // The one notice shape (HQ FORM-CONCEPT.md): title, the assets, where they go, one action.
    expect(text(warning?.querySelector('.c21-notice-title') ?? null)).toBe('Choose a coin for this payment');
    expect(text(m.q('mint-expert-list-line'))).toBe('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');
    expect(text(m.q('mint-funding-expert-required-text'))).toBe(
      'They leave the coin and go to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(m.q('mint-funding-expert-required-choose'))).toBe('Choose a coin');
    const link = m.q('mint-funding-expert-required-inscription') as HTMLAnchorElement;
    expectInscriptionLine(link, INSCRIPTION_ID);
    expect(text(link.closest('li'))).toBe(`Inscription ${shortId(INSCRIPTION_ID)}`);
    expect(link.getAttribute('href')).toBe(`https://ordpool.space/tx/${'e'.repeat(64)}?artifact=${INSCRIPTION_ID}`);
    expect(m.q('mint-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('named-assets: the mint CTA is disabled', async () => {
    const coin = fundingCoin(30_000, 0x62);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await m.connect(oneAddressTestWallet(), 'expert-required');
    expect(m.cta().disabled).toBe(true);
  });

  it('named-assets: the picker lists the coin and marks none as recommended', async () => {
    const coin = fundingCoin(30_000, 0x63);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await m.connect(oneAddressTestWallet(), 'expert-required');
    expect(m.q(`utxo-row-${coin.txid}-${coin.vout}`)).not.toBeNull();
    expect(m.star()).toBeNull();
    // The SDK's best fit is named for the deliberate choice, in place.
    const bestFit = m.q(`utxo-row-${coin.txid}-${coin.vout}`)?.querySelector('[data-testid="utxo-best-fit"]') ?? null;
    expect(text(bestFit)).toBe('Best fit, not picked');
  });

  it('unnamed-assets (separate-address wallet, bare has-assets verdict): its own warning, never a notice', async () => {
    const coin = fundingCoin(30_000, 0x64);
    const m = await mount({ coins: [coin], scan: 'bare-has-assets' });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await m.connect(testWallet(), 'expert-required');

    expect(m.q('mint-funding-expert-required')?.getAttribute('data-cause')).toBe('unnamed-assets');
    expect(text(m.q('mint-expert-list-line'))).toBe('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');
    expect(text(m.q('mint-funding-expert-required-text'))).toBe(
      'Whatever it carries leaves the coin and goes to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(m.q('mint-funding-expert-required-heading'))).toBe('Choose a coin for this payment');
    expect(text(m.q('mint-funding-expert-required-incomplete'))).toBe('It carries assets that could not be named.');
    expect(m.q('mint-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('unnamed-assets: the mint CTA is disabled and no coin carries the star', async () => {
    const coin = fundingCoin(30_000, 0x65);
    const m = await mount({ coins: [coin], scan: 'bare-has-assets' });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await m.connect(testWallet(), 'expert-required');
    expect(m.cta().disabled).toBe(true);
    expect(m.star()).toBeNull();
  });

  it('unknown-content (separate-address wallet, only a coin ord has not indexed): the "Couldn\'t check" warning', async () => {
    const coin = fundingCoin(30_000, 0x66);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await m.connect(testWallet(), 'expert-required');

    expect(m.q('mint-funding-expert-required')?.getAttribute('data-cause')).toBe('unknown-content');
    // The SDK's muted line over the list (expertRequiredListLine).
    expect(text(m.q('mint-expert-list-line'))).toBe('What these coins carry could not be checked. Check again, or pick one below to pay with it anyway.');
    expect(text(m.q('mint-funding-expert-required-heading'))).toBe('Choose a coin for this payment');
    expect(text(m.q('mint-funding-expert-required-incomplete'))).toBe('What it carries could not be checked.');
    expect(text(m.q('mint-funding-expert-required-text'))).toBe(
      'Whatever it carries leaves the coin and goes to whoever this transaction pays, back to you as change, or to the miners.',
    );
    expect(text(m.q('mint-funding-retry-scan'))).toBe('Try again');
    expect(m.q('mint-asset-notice')).toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('unknown-content: the mint CTA is disabled and no coin carries the star', async () => {
    const coin = fundingCoin(30_000, 0x67);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await m.connect(testWallet(), 'expert-required');
    expect(m.cta().disabled).toBe(true);
    expect(m.star()).toBeNull();
  });

  it('unknown-content: Retry scan asks ord again and, once ord answers clean, the coin is auto-picked', async () => {
    const coin = fundingCoin(30_000, 0x68);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await m.connect(testWallet(), 'expert-required');
    const ordAsks = () => io!.calls.filter((u) => u === `${FUNDING_TEST_CONFIG.ordApiUrl}/output/${outpointKey(coin)}`).length;
    const before = ordAsks();

    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    (m.q('mint-funding-retry-scan') as HTMLButtonElement).click();
    await m.until(() => m.fixture.componentInstance.debugFunding().status === 'auto', 'auto after retry');
    await m.until(() => !m.cta().disabled, 'CTA enabled after retry');

    expect(ordAsks()).toBeGreaterThan(before);
    expect(m.q('mint-funding-expert-required')).toBeNull();
    expect(m.star()).not.toBeNull();
  });
});

// Seam test: the SDK stops asking a silent index after a few coins, and the
// page has to say "not checked" about the coins it never asked about too.
describe('Mint: the ords take every request and never answer', () => {
  /** The longest a person waits for the warning, whatever the number of coins: one read limit (30 s) and two last tries (10 s each), and the 1 s step below. */
  const VERDICT_WITHIN_MS = 51_000;

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(async () => {
    // The SDK's places for coin checks are shared by the whole file: every open
    // read runs into its limit here, or it would hold its place in the next test.
    await jest.advanceTimersByTimeAsync(600_000);
    jest.useRealTimers();
  });

  async function silentPage() {
    // Enough coins that several checks run side by side and some are still never asked about.
    const coins = Array.from({ length: 30 }, (_, i) => fundingCoin(30_000 + i, 0x90 + i));
    const m = await mount({ coins });
    io!.silenceOrds();
    /** Let the clock run in steps of a second until `done()`; how long that took. */
    const waitFor = async (done: () => boolean, what: string): Promise<number> => {
      for (let ms = 0; ms <= 600_000; ms += 1_000) {
        m.fixture.detectChanges();
        if (done()) return ms;
        await jest.advanceTimersByTimeAsync(1_000);
      }
      throw new Error(`not within ten minutes: ${what}`);
    };
    m.wallets.connectedWalletSubject.next(testWallet());
    const waited = await waitFor(() => m.fixture.componentInstance.debugFunding().status === 'expert-required', 'the verdict');
    return { ...m, coins, waited, waitFor };
  }

  it('the warning stands within one wait, not one per coin, the button is off, and it can be tried again', async () => {
    const m = await silentPage();
    expect(m.waited).toBeLessThanOrEqual(VERDICT_WITHIN_MS);
    expect(m.q('mint-funding-expert-required')?.getAttribute('data-cause')).toBe('unknown-content');
    expect(text(m.q('mint-funding-expert-required-incomplete'))).toBe('What it carries could not be checked.');
    expect(text(m.q('mint-funding-retry-scan'))).toBe('Try again');
    expect(m.cta().disabled).toBe(true);
    expect(m.star()).toBeNull();
  });

  it('a coin nobody asked about has its "Check", and once picked it is told as unchecked, never as likely plain', async () => {
    const m = await silentPage();
    m.openList();
    const unasked = m.coins.filter((c) => m.q(`utxo-row-${c.txid}-${c.vout}`)?.getAttribute('data-bucket') === 'unscanned');
    expect(unasked.length).toBeGreaterThan(0);
    const coin = unasked[0];
    expect(text(m.q(`utxo-scan-${coin.txid}`))).toBe('Check');

    (m.q(`utxo-pick-${coin.txid}`) as HTMLInputElement).click();
    await m.waitFor(() => m.q('mint-consent-box') !== null, 'the checkbox for the picked coin');
    expect(m.cta().disabled).toBe(true);
    expect(text(m.q('mint-consent-statement'))).toBe(UNCHECKED_COIN_STATEMENT);
    expect(m.q('unscanned-info')).toBeNull();

    (m.q('mint-consent-box') as HTMLInputElement).click();
    await m.waitFor(() => m.fixture.componentInstance.selectedRow()?.utxo.txid === coin.txid, 'the confirmed coin is the one the mint spends');
    expect(text(m.q('asset-found-warning-heading'))).toBe('This payment uses a coin whose contents could not be checked');
    expect(m.q('unscanned-info')).toBeNull();
  });

  it('nobody touches the page: it does not start the check again by itself, and the coins it never asked about keep their "Check"', async () => {
    const m = await silentPage();
    m.openList();
    const autoScan = jest.spyOn(TestBed.inject(UtxoContentScanner), 'autoScan');
    for (let second = 0; second < 600; second++) {
      await jest.advanceTimersByTimeAsync(1_000);
      m.fixture.detectChanges();
    }
    expect(autoScan.mock.calls).toEqual([]);
    expect(m.coins.filter((c) => text(m.q(`utxo-scan-${c.txid}`)) === 'Check').length).toBeGreaterThan(0);
  });
});

describe('Mint: the asset notice (separate-address wallet, named assets) stays a notice', () => {

  it('names the inscription on the coin', async () => {
    const coin = fundingCoin(30_000, 0x69);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-asset-notice') !== null, 'notice rendered');
    expectInscriptionLine(m.q('mint-asset-notice-inscription'), INSCRIPTION_ID);
    expect(m.q('mint-funding-expert-required')).toBeNull();
  });

  it('keeps the mint CTA enabled and marks the asset coin "Best fit", never "Recommended"', async () => {
    const coin = fundingCoin(30_000, 0x6a);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => !m.cta().disabled, 'CTA enabled');
    const row = m.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(text(row?.querySelector('[data-testid="utxo-best-fit"]') ?? null)).toBe('Best fit');
    expect(row?.querySelector('[data-testid="utxo-recommended"]')).toBeNull();
  });

  it('a clean coin on auto is "Recommended"', async () => {
    const coin = fundingCoin(200_000, 0x6c);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await m.connect(testWallet(), 'auto');
    const row = m.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(text(row?.querySelector('[data-testid="utxo-recommended"]') ?? null)).toBe('Recommended');
  });

  // SEAM TEST, load-bearing: the ledger's row labels are the SDK's LEDGER_LABELS,
  // the one set ordpool.space, cat21.space and cubes share (HQ FORM-CONCEPT
  // "Cost line"). The SDK proves the strings; only this page proves it renders them.
  it('the ledger rows and "Paid from" carry the SDK\'s LEDGER_LABELS', async () => {
    const coin = fundingCoin(30_000, 0x6b);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('cost-ledger') !== null, 'ledger rendered');
    const ledger = m.q('cost-ledger');
    const labels = [...(ledger?.querySelectorAll('.cost-row > th') ?? [])].map((th) => th.textContent?.trim());
    expect(labels).toEqual([LEDGER_LABELS.networkFee, LEDGER_LABELS.newAsset('cat'), LEDGER_LABELS.change]);
    expect(ledger?.querySelector('.cost-paid-from-label')?.textContent?.trim()).toBe(LEDGER_LABELS.paidFrom);
  });

  /* jscpd:ignore-start -- the per-consumer B1 seam tests (mint/transfer/place-bid)
     are intentionally the same shape; each proves its OWN page names the picked
     coin, so they are not a DRY violation to factor out. */
  // B1: when no clean coin covers (status asset-notice), picking a DIFFERENT asset
  // coin must make the notice name the coin the mint WILL spend (the resolved
  // pick), not the recommended one. Reverting `noticeAssets` to `recommended.assets`
  // turns this red.
  it('after picking a different asset coin, the notice names the PICKED coin, not the recommended one', async () => {
    const INSCRIPTION_A = `${'a'.repeat(64)}i0`; // on the recommended coin
    const INSCRIPTION_B = `${'b'.repeat(64)}i0`; // on the picked coin
    const recommended = fundingCoin(30_000, 0x70);
    const picked = fundingCoin(60_000, 0x71);
    const m = await mount({ coins: [recommended, picked] });
    io!.setCoinAnswers(coinAnswers(recommended, { inscriptions: [INSCRIPTION_A] }));
    io!.setCoinAnswers(coinAnswers(picked, { inscriptions: [INSCRIPTION_B] }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-asset-notice') !== null, 'notice rendered');
    expectInscriptionLine(m.q('mint-asset-notice-inscription'), INSCRIPTION_A);

    m.openList();

    (m.el.querySelector(`input[data-testid="utxo-pick-override-${picked.txid}"]`) as HTMLButtonElement).click();
    await m.until(
      () => m.fixture.componentInstance.resolvedFundingUtxo()?.txid === picked.txid
        && m.fixture.componentInstance.resolvedFundingStatus() !== 'scanning',
      'picked coin resolved',
    );
    expectInscriptionLine(m.q('mint-asset-notice-inscription'), INSCRIPTION_B);
  });
  /* jscpd:ignore-end */
});

describe('Mint: deliberately picking an asset coin while a clean coin covers (audit B1, > 50k)', () => {

  // The audit case: a clean coin is recommended, but the person picks a LARGE
  // asset coin (above AUTO_SCAN_MAX_VALUE_SAT = 50k). The recommendation
  // force-scans every covering coin, and the picker reads that one shared scan,
  // so the big coin shows as an asset (not "not scanned") and the picker offers
  // "Use anyway". Picking it must raise the stronger asset-found-warning BEFORE
  // the mint click, naming the PICKED coin's inscription. A private scanner here
  // (the pre-fix wiring) left the coin unscanned, so this warning never showed.
  it('shows the asset-found-warning naming the picked coin, with the mint CTA still enabled', async () => {
    const INSCRIPTION = `${'c'.repeat(64)}i0`;
    const clean = fundingCoin(100_000, 0x74);        // recommended (clean, covers)
    const bigAsset = fundingCoin(2_000_000, 0x75);   // > 50k, carries an inscription
    const m = await mount({ coins: [clean, bigAsset] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setCoinAnswers(coinAnswers(bigAsset, { inscriptions: [INSCRIPTION] }));
    await m.connect(testWallet(), 'auto'); // a clean coin covers -> auto-pick, no notice

    // The big asset coin is force-scanned by the recommendation and shows as an
    // asset in the picker (not "not scanned"), despite being above the 50k cap.
    const assetRow = m.q(`utxo-row-${bigAsset.txid}-${bigAsset.vout}`);
    await m.until(() => assetRow?.getAttribute('data-bucket') === 'assets', 'big coin scanned to assets');
    // Nothing warns yet: the recommended (clean) coin is the one that would spend.
    expect(m.q('asset-found-warning')).toBeNull();

    // The person picks the big asset coin.
    m.openList();
    (m.el.querySelector(`input[data-testid="utxo-pick-override-${bigAsset.txid}"]`) as HTMLButtonElement).click();
    await m.until(
      () => m.fixture.componentInstance.resolvedFundingUtxo()?.txid === bigAsset.txid
        && m.fixture.componentInstance.resolvedFundingStatus() !== 'scanning',
      'big asset coin resolved',
    );

    // The stronger danger warning is up BEFORE the mint click and names the coin.
    const warning = m.q('asset-found-warning');
    expect(warning).not.toBeNull();
    expect(text(warning)).toContain(shortId(INSCRIPTION));
    // Informational, not a hard block: the person owns their funds.
    expect(m.cta().disabled).toBe(false);
  });

  it('content unknown: a deliberate pick of a coin ord has not indexed is named as unchecked', async () => {
    const clean = fundingCoin(100_000, 0x76);
    const unknown = fundingCoin(60_000, 0x77);
    const m = await mount({ coins: [clean, unknown] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(unknown), notIndexedOutputFixture());
    await m.connect(testWallet(), 'auto');

    m.openList();
    (m.el.querySelector(`input.utxo-pick[data-testid$="-${unknown.txid}"]`) as HTMLInputElement).click();
    expect(await m.confirmPickedCoin()).toBe(UNCHECKED_COIN_STATEMENT);
    await m.until(
      () => m.fixture.componentInstance.resolvedFundingUtxo()?.txid === unknown.txid
        && m.fixture.componentInstance.resolvedFundingStatus() !== 'scanning',
      'unknown coin resolved',
    );

    expect(text(m.q('asset-found-warning-heading'))).toBe('This payment uses a coin whose contents could not be checked');
    expect(m.cta().disabled).toBe(false);
  });
});

describe('Mint: on expert-required, a deliberate pick is the coin the notice names', () => {

  // The notice above the button binds to the coin the mint SPENDS
  // (resolvedFundingUtxo). The expert-required warning about the recommended
  // coin shows only while no coin is spent; beside a spent coin it would name
  // a coin the mint does not spend.
  it('A: one-address wallet, two asset coins, pick the other: only the picked coin is named', async () => {
    const INSCRIPTION_A = `${'a'.repeat(64)}i0`;
    const INSCRIPTION_B = `${'b'.repeat(64)}i0`;
    const recommended = fundingCoin(30_000, 0x7a);
    const picked = fundingCoin(60_000, 0x7b);
    const m = await mount({ coins: [recommended, picked] });
    io!.setCoinAnswers(coinAnswers(recommended, { inscriptions: [INSCRIPTION_A] }));
    io!.setCoinAnswers(coinAnswers(picked, { inscriptions: [INSCRIPTION_B] }));
    await m.connect(oneAddressTestWallet(), 'expert-required');
    expectInscriptionLine(m.q('mint-funding-expert-required-inscription'), INSCRIPTION_A);

    m.openList();
    (m.el.querySelector(`input[data-testid="utxo-pick-override-${picked.txid}"]`) as HTMLInputElement).click();
    await m.until(
      () => m.fixture.componentInstance.resolvedFundingUtxo()?.txid === picked.txid
        && m.fixture.componentInstance.resolvedFundingStatus() !== 'scanning',
      'picked coin resolved',
    );

    expectInscriptionLine(m.q('asset-found-warning-inscription'), INSCRIPTION_B);
    expect(m.q('mint-funding-expert-required')).toBeNull();
    expect(m.el.querySelectorAll('[data-testid$="-inscription"]').length).toBe(1);
  });
});

describe('Mint: a blocked mint renders the facts the FundingBlockedError carries', () => {

  it('named-assets: a mint that reaches the orchestrator is refused with the cause and coin the warning shows; nothing is signed', async () => {
    const coin = fundingCoin(30_000, 0x6b);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    provider = installFakeCat21Provider();
    await m.connect(oneAddressTestWallet(), 'expert-required');
    const mintSpy = jest.spyOn(m.orch, 'mint');

    // The disabled CTA keeps a person out; a stale click reaches mint() directly.
    await expect(m.fixture.componentInstance.mint()).resolves.toBeUndefined();
    m.fixture.detectChanges();

    const err: unknown = await (mintSpy.mock.results[0]!.value as Promise<unknown>).catch((e: unknown) => e);
    expect(isFundingBlockedError(err)).toBe(true);
    if (!isFundingBlockedError(err)) return;
    expect(err.cause).toBe('named-assets');
    expect(m.q('mint-funding-expert-required')?.getAttribute('data-cause')).toBe(err.cause);
    expect(err.recommendation.recommended).toEqual({
      txid: coin.txid,
      vout: coin.vout,
      value: 30_000,
      bucket: 'assets',
      assets: { inscriptionIds: [INSCRIPTION_ID], runeNames: [], catIds: [], cats: [], catSat: null, rareSat: null, rareSats: [], moreRareSats: false, incomplete: false, runeBalances: null },
    });
    expectInscriptionLine(m.q('mint-funding-expert-required-inscription'), err.recommendation.recommended.assets?.inscriptionIds[0]);
    expect(m.cta().disabled).toBe(true);
    expect(provider.requests).toEqual([]);
    expect(io!.broadcasts).toEqual([]);
  });
});

/**
 * Every warning and notice stands before the button in the document, so a
 * person meets it before the click (HQ "Never let a user spend an asset to
 * the miners by accident": a notice shown after the click does not count).
 */
describe('Mint: every funding warning stands before the button', () => {
  const before = (a: Element | null, b: Element | null): boolean =>
    !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it('expert-required, named assets (one-address wallet)', async () => {
    const coin = fundingCoin(60_000, 0xe1);
    const t = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await t.connect(oneAddressTestWallet(), 'expert-required');
    expect(before(t.q('mint-funding-expert-required'), t.cta())).toBe(true);
  });

  it('expert-required, unnamed assets (bare has-assets verdict)', async () => {
    const coin = fundingCoin(60_000, 0xe2);
    const t = await mount({ coins: [coin], scan: 'bare-has-assets' });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await t.connect(testWallet(), 'expert-required');
    expect(t.q('mint-funding-expert-required')?.getAttribute('data-cause')).toBe('unnamed-assets');
    expect(before(t.q('mint-funding-expert-required'), t.cta())).toBe(true);
  });

  it('expert-required, content unknown (a coin ord has not indexed)', async () => {
    const coin = fundingCoin(60_000, 0xe3);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), notIndexedOutputFixture());
    await t.connect(testWallet(), 'expert-required');
    expect(t.q('mint-funding-expert-required')?.getAttribute('data-cause')).toBe('unknown-content');
    expect(before(t.q('mint-funding-expert-required'), t.cta())).toBe(true);
  });

  it('asset-notice (separate-address wallet, named assets)', async () => {
    const coin = fundingCoin(60_000, 0xe4);
    const t = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await t.connect(testWallet(), 'asset-notice');
    await t.until(() => t.q('mint-asset-notice') !== null, 'notice rendered');
    expect(before(t.q('mint-asset-notice'), t.cta())).toBe(true);
  });

  it('a deliberate pick of an asset coin while a clean coin covers', async () => {
    const clean = fundingCoin(200_000, 0xe5);
    const picked = fundingCoin(60_000, 0xe6);
    const t = await mount({ coins: [clean, picked] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setCoinAnswers(coinAnswers(picked, { inscriptions: [INSCRIPTION_ID] }));
    await t.connect(testWallet(), 'auto');
    t.openList();
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${picked.txid}"]`) as HTMLInputElement).click();
    await t.until(() => t.q('asset-found-warning') !== null, 'notice for the picked coin');
    expect(before(t.q('asset-found-warning'), t.cta())).toBe(true);
  });
});

/**
 * SDK ad62e0c on this page (consumer note 1, 3, 6): a deliberately picked coin
 * says why it is not plain bitcoin, every rare sat on a coin gets its own
 * linked line, and a coin whose full ord could not answer for everything is
 * never named. Every case also pins the notice before the button.
 */
describe('Mint: what a coin that is not plain bitcoin says, before the button', () => {
  const before = (a: Element | null, b: Element | null): boolean =>
    !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  type Mounted = Awaited<ReturnType<typeof mount>>;
  /** Pick `c`; for a coin the SDK could not fully check, tick its box (`statement`) first. */
  async function pick(t: Mounted, c: TxnOutput, statement: string | null = null): Promise<void> {
    t.openList();
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${c.txid}"]`) as HTMLInputElement).click();
    if (statement !== null) expect(await t.confirmPickedCoin()).toBe(statement);
    await t.until(() => t.q('asset-found-warning') !== null && !t.cta().disabled, 'notice for the picked coin, button enabled');
  }
  const heading = (t: Mounted) => text(t.q('asset-found-warning-heading'));

  it('7: with rare palindromes on, the captured regtest coin names its 3D palindrome, linked to its sat, in the warning and on the card, before the button', async () => {
    const coin = fundingCoin(60_000, 0xf8);
    const t = await mount({ coins: [coin], palindromes: 'on' });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(oneAddressTestWallet(), 'expert-required');
    const line = t.q('mint-funding-expert-required-raresat');
    expect(text(line)).toBe('Rare sat: 3D palindrome 664999999466');
    expect(line?.getAttribute('href')).toBe('/sat/664999999466');
    const cardLines = [...(t.q(`utxo-row-${coin.txid}-${coin.vout}`)?.querySelectorAll('[data-testid="utxo-content-line"]') ?? [])].map((l) => text(l));
    expect(cardLines).toEqual(['Rare sat: 3D palindrome 664999999466']);
    expect(before(t.q('mint-funding-expert-required'), t.cta())).toBe(true);
  });

  it('7: with rare palindromes off, the same coin is plain bitcoin', async () => {
    const coin = fundingCoin(60_000, 0xf9);
    const t = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    await t.connect(oneAddressTestWallet(), 'auto');
    expect(t.q('mint-funding-expert-required')).toBeNull();
  });

  it('1: a picked coin whose scan failed: "could not be checked", the button enabled, the notice before it', async () => {
    const clean = fundingCoin(200_000, 0xf1);
    const failed = fundingCoin(60_000, 0xf2);
    const t = await mount({ coins: [clean, failed] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(failed), notIndexedOutputFixture());
    await t.connect(testWallet(), 'auto');
    await pick(t, failed, UNCHECKED_COIN_STATEMENT);
    expect(heading(t)).toBe('This payment uses a coin whose contents could not be checked');
    expect(t.cta().disabled).toBe(false);
    expect(before(t.q('asset-found-warning'), t.cta())).toBe(true);
  });

  it('a picked coin whose scan failed can be read again from the notice: Try again asks ord again, and a clean answer clears the notice', async () => {
    const clean = fundingCoin(200_000, 0xf6);
    const failed = fundingCoin(60_000, 0xf7);
    const t = await mount({ coins: [clean, failed] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(failed), notIndexedOutputFixture());
    await t.connect(testWallet(), 'auto');
    await pick(t, failed, UNCHECKED_COIN_STATEMENT);
    const retry = t.q('mint-spent-coin-retry') as HTMLButtonElement | null;
    expect(retry?.textContent?.trim()).toBe('Try again');
    expect(t.q('asset-found-warning')?.contains(retry)).toBe(true);

    const asked = () => io!.calls.filter((u) => u.endsWith(`/output/${outpointKey(failed)}`)).length;
    const askedBefore = asked();
    io!.setOutput(outpointKey(failed), cleanOutputFixture());
    retry?.click();
    await t.until(() => asked() > askedBefore && t.q('asset-found-warning') === null, 'the coin read again and clean');
    expect(t.q('mint-spent-coin-retry')).toBeNull();
  });

  it('1: a picked coin with assets the scan could not name: "could not be named", the button enabled, the notice before it', async () => {
    const coin = fundingCoin(60_000, 0xf3);
    const t = await mount({ coins: [coin], scan: 'bare-has-assets' });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    await t.connect(testWallet(), 'expert-required');
    await pick(t, coin);
    expect(heading(t)).toBe('This payment uses a coin with assets that could not be named');
    expect(t.cta().disabled).toBe(false);
    expect(before(t.q('asset-found-warning'), t.cta())).toBe(true);
  });

  it('3: a coin with two block starts names two rare sats, each linked to its sat page, before the button', async () => {
    const coin = fundingCoin(60_000, 0xf4);
    const t = await mount({ coins: [coin] });
    const plain = cleanOutputFixture();
    io!.setOutput(outpointKey(coin), { ...plain, ord: { ...plain.ord, sat_ranges: [[5_000_000_000, 5_000_000_300], [10_000_000_000, 10_000_000_300]] } });
    await t.connect(oneAddressTestWallet(), 'expert-required');
    const lines = [...t.el.querySelectorAll('[data-testid="mint-funding-expert-required-raresat"]')] as HTMLAnchorElement[];
    expect(lines.map((a) => a.getAttribute('href'))).toEqual(['/sat/5000000000', '/sat/10000000000']);
    expect(before(t.q('mint-funding-expert-required'), t.cta())).toBe(true);
  });

  it('6: a full ord that cannot answer for runes: the inscription it names, "Other content on this coin could not be checked", "could not be checked", before the button', async () => {
    const coin = fundingCoin(60_000, 0xf5);
    const t = await mount({ coins: [coin] });
    const inscribed = coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] });
    io!.setCoinAnswers({ ...inscribed, ord: { ...inscribed.ord, runes: null } });
    await t.connect(testWallet(), 'expert-required');
    // The scan names the inscription but ord cannot say on which sat it
    // sits (no runes map, so the read is incomplete): the SDK's
    // funding-sat-position-unknown statement.
    await pick(t, coin, `I know that this coin carries Inscription ${shortId(INSCRIPTION_ID)}, but not on which of its sats, so the new cat may go onto it, and it goes to the miner as fee, where it is lost.\n${UNCHECKED_COIN_STATEMENT}`);
    expect(heading(t)).toBe('This payment uses a coin whose contents could not be checked');
    expectInscriptionLine(t.q('asset-found-warning-inscription'), INSCRIPTION_ID);
    expect(text(t.q('asset-found-warning-incomplete'))).toBe('Other content on this coin could not be checked');
    expect(before(t.q('asset-found-warning'), t.cta())).toBe(true);
  });

  it.each<[string, 'ordApiUrl' | 'cat21OrdApiUrl', string]>([
    ['cat21-ord', 'cat21OrdApiUrl', `Inscription ${shortId(INSCRIPTION_ID)}`],
    ['ord', 'ordApiUrl', 'Cat #2'],
  ])('%s gives no answer for a coin with an inscription and a cat: one box says what was read and that the rest was not, and the wallet is asked only after the tick', async (_index, url, read) => {
    const coin = fundingCoin(60_000, 0xf6);
    const t = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID], cats: [{ catId: parseCatId('c'.repeat(64)), number: 2 }] }));
    io!.breakOff(`${FUNDING_TEST_CONFIG[url]}/output/${outpointKey(coin)}`);
    provider = installFakeCat21Provider();
    await t.connect(testWallet(), 'expert-required');
    t.openList();
    (t.el.querySelector(`input.utxo-pick[data-testid$="-${coin.txid}"]`) as HTMLInputElement).click();
    await t.until(() => t.q('mint-consent-box') !== null, 'the box');
    expect(t.cta().disabled).toBe(true);
    t.cta().click();
    expect(provider.requests).toEqual([]);
    expect((await t.confirmPickedCoin())?.replace(/\u00a0/g, ' ')).toBe(
      `I know that this coin carries ${read}, but not on which of its sats, so the new cat may go onto it, and it goes to the miner as fee, where it is lost.\n${UNCHECKED_COIN_STATEMENT}`,
    );
    await t.until(() => !t.cta().disabled, 'the button enabled after the tick');
    t.cta().click();
    await t.until(() => provider!.requests.length > 0, 'the wallet asked to sign');
  });
});

describe('Mint: the asset notice proceeds to a mint with the noticed coin', () => {

  it('a separate-address wallet whose only cover carries a named inscription mints after the notice, spending that coin', async () => {
    const coin = fundingCoin(30_000, 0x6c);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    provider = installFakeCat21Provider();
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-asset-notice') !== null && !m.cta().disabled, 'notice beside an enabled CTA');
    expectInscriptionLine(m.q('mint-asset-notice-inscription'), INSCRIPTION_ID);

    m.cta().click();
    await m.until(() => m.q('mint-success') !== null, 'mint success');

    expect(provider.requests.map((r) => r.signAtIndex)).toEqual([[0]]);
    expect(io!.broadcasts).toHaveLength(1);
    const tx = btc.Transaction.fromRaw(hex.decode(io!.broadcasts[0]!), { allowUnknownOutputs: true });
    expect(tx.inputsLength).toBe(1);
    expect(hex.encode(tx.getInput(0).txid!)).toBe(coin.txid);
    expect(tx.getInput(0).index).toBe(coin.vout);
    expect(tx.lockTime).toBe(21);
    expect(io!.unexpected).toEqual([]);
  });
});

/*
 * Cat numbers on every funding surface (seam: SDK scanner -> page). The real
 * UtxoContentScanner reads the cat's number from cat21-ord's /inscription
 * (the SDK's captured regtest answer for cat #2), and the picker row, the asset
 * notice, the expert-required warning and the asset-found-warning each name it
 * as "Cat #2", linked to /cat/2. Load-bearing: the SDK's own suite proves the
 * scan carries `cats`; only this proves the page renders them.
 */
describe('Mint: cats on a funding coin are named by number', () => {
  /** A cat id (its mint txid); `coinAnswers(coin, { cats: [{ catId: CAT_ID, number: n }] })` serves its cat21-ord `/inscription` with number n. */
  const CAT_ID = parseCatId('1b93'.padEnd(64, 'c'));

  /** The `Cat #N` links under `root` with the given testid. */
  const catLinks = (root: Element | null, testid: string) =>
    Array.from(root?.querySelectorAll(`[data-testid="${testid}"]`) ?? []).map((a) => ({
      label: text(a),
      href: a.getAttribute('href'),
    }));

  /** The cat lines of a coin card: the SDK's coinAssetLines, rendered as links. */
  const cardCatLinks = (row: Element | null) =>
    Array.from(row?.querySelectorAll('[data-testid="utxo-content-line"] a') ?? [])
      .map((a) => ({ label: text(a), href: a.getAttribute('href') }))
      .filter((l) => l.label?.startsWith('Cat ') ?? false);

  it('the asset notice and the picker row name the cat as "Cat #2", linked to /cat/2', async () => {
    const coin = fundingCoin(30_000, 0x80);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { cats: [{ catId: CAT_ID, number: 2 }] }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-asset-notice-cat') !== null, 'notice cat rendered');
    expect(catLinks(m.el, 'mint-asset-notice-cat')).toEqual([{ label: 'Cat #2', href: '/cat/2' }]);
    const row = m.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(cardCatLinks(row)).toEqual([{ label: 'Cat #2', href: '/cat/2' }]);
  });

  it('the expert-required warning (one-address wallet) names the cat as "Cat #2"', async () => {
    const coin = fundingCoin(30_000, 0x81);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { cats: [{ catId: CAT_ID, number: 2 }] }));
    await m.connect(oneAddressTestWallet(), 'expert-required');
    await m.until(() => m.q('mint-funding-expert-required-cat') !== null, 'warning cat rendered');
    expect(catLinks(m.el, 'mint-funding-expert-required-cat')).toEqual([{ label: 'Cat #2', href: '/cat/2' }]);
    expect(m.cta().disabled).toBe(true);
  });

  it('the asset-found-warning on a deliberately picked cat coin names "Cat #2"', async () => {
    const clean = fundingCoin(100_000, 0x82);
    const catCoin = fundingCoin(60_000, 0x83);
    const m = await mount({ coins: [clean, catCoin] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setCoinAnswers(coinAnswers(catCoin, { cats: [{ catId: CAT_ID, number: 2 }] }));
    await m.connect(testWallet(), 'auto');
    const row = m.q(`utxo-row-${catCoin.txid}-${catCoin.vout}`);
    await m.until(() => row?.getAttribute('data-bucket') === 'assets', 'cat coin scanned to assets');
    m.openList();
    (m.el.querySelector(`input[data-testid="utxo-pick-override-${catCoin.txid}"]`) as HTMLButtonElement).click();
    await m.until(() => m.q('asset-found-warning-cat') !== null, 'asset-found-warning cat rendered');
    expect(catLinks(m.el, 'asset-found-warning-cat')).toEqual([{ label: 'Cat #2', href: '/cat/2' }]);
  });

  // The Genesis Cat's number is 0, which is falsy: a truthiness check on the
  // number (`cat.number ? ...`) sends it to the unnumbered fallback.
  it('the Genesis Cat (number 0) is named "Cat #0", linked to /cat/0, not the fallback', async () => {
    const coin = fundingCoin(30_000, 0x85);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { cats: [{ catId: CAT_ID, number: 0 }] }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-asset-notice-cat') !== null, 'notice cat rendered');
    expect(catLinks(m.el, 'mint-asset-notice-cat')).toEqual([{ label: 'Cat #0', href: '/cat/0' }]);
    const row = m.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(cardCatLinks(row)).toEqual([{ label: 'Cat #0', href: '/cat/0' }]);
  });

  // cat21-ord gives a cat's number and its satpoint in the same answer: when
  // that answer is missing, the SDK cannot place the cat on the coin and does
  // not spend it (a refusal without a checkbox), so no notice names the cat.
  it('a cat whose number cat21-ord cannot give: the coin is not used, the SDK says why, and no badge marks it', async () => {
    const coin = fundingCoin(30_000, 0x84);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { cats: [{ catId: CAT_ID, number: 155 }] }));
    io!.setInscription(cat21OrdKeyOfCat(CAT_ID), 'not-found');
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-consent-reason') !== null, 'the refusal sentence');
    expect(text(m.q('mint-consent-reason'))).toBe(
      'The coin paying for this mint carries a cat whose number is not known, and it has no position on the coin, so it is not used.',
    );
    expect(m.q('mint-consent-box')).toBeNull();
    expect(m.q('mint-asset-notice-cat')).toBeNull();
    expect(m.cta().disabled).toBe(true);
    const row = m.q(`utxo-row-${coin.txid}-${coin.vout}`);
    expect(row?.textContent ?? '').not.toContain(shortenIdentifier(CAT_ID));
    // recommendedUsable is false: the coin the SDK will not use is never marked.
    expect(row?.querySelector('[data-testid="utxo-best-fit"]')).toBeNull();
    expect(row?.querySelector('[data-testid="utxo-recommended"]')).toBeNull();
  });
});

/*
 * A retry scan must reach the orchestrator. The picker's "Retry scan" asks the
 * shared scanner; without a re-read afterwards the recommendation keeps the
 * pinned coin as 'failed' and mint() spends it even though the retry just
 * found an inscription on it. With the re-read the SDK compares the pin's
 * shown content ('failed') with the new scan ('assets') and drops the pin as
 * `contents-changed`: the notice names it, and a mint click is refused with a
 * confirm-again message instead of spending it.
 */
describe('Mint: a retry scan on a pinned coin reaches the recommendation', () => {
  it('a pinned coin whose retry finds an inscription is dropped as contents-changed, and the mint click is refused', async () => {
    const INSCRIPTION = `${'d'.repeat(64)}i0`;
    const clean = fundingCoin(100_000, 0x90);
    const flaky = fundingCoin(60_000, 0x91);
    const m = await mount({ coins: [clean, flaky] });
    io!.setOutput(outpointKey(clean), cleanOutputFixture());
    io!.setOutput(outpointKey(flaky), notIndexedOutputFixture());
    await m.connect(testWallet(), 'auto');
    const row = () => m.q(`utxo-row-${flaky.txid}-${flaky.vout}`);
    await m.until(() => row()?.getAttribute('data-bucket') === 'failed', 'flaky coin shows scan failed');

    // The person pins the coin whose scan failed.
    m.openList();
    (m.el.querySelector(`input[data-testid="utxo-pick-${flaky.txid}"]`) as HTMLButtonElement).click();
    expect(await m.confirmPickedCoin()).toBe(UNCHECKED_COIN_STATEMENT);
    await m.until(() => m.fixture.componentInstance.resolvedFundingUtxo()?.txid === flaky.txid, 'flaky coin pinned');

    // ord catches up: the coin carries an inscription. The picker's Retry scan.
    io!.setCoinAnswers(coinAnswers(flaky, { inscriptions: [INSCRIPTION] }));
    (m.q(`utxo-scan-${flaky.txid}`) as HTMLButtonElement).click();
    await m.until(() => m.fixture.componentInstance.droppedSelection()?.reason === 'contents-changed', 'pin dropped as contents-changed');

    expect(text(m.q('mint-dropped-selection'))).toBe('What the coin you picked carries has changed since you picked it, so your pick was set aside. Pick it again to pay with it as it is now.');
    expect(m.fixture.componentInstance.resolvedFundingUtxo()?.txid).toBe(clean.txid);

    // The click is refused, not silently moved to another coin: the SDK asks
    // the person to confirm a coin again, naming the dropped one. Nothing is
    // signed or broadcast.
    provider = installFakeCat21Provider();
    await m.fixture.componentInstance.mint();
    expect(m.fixture.componentInstance.fundingReconfirm()).toEqual({
      before: 'The selected funding UTXO ',
      outpoint: { txid: flaky.txid, vout: flaky.vout },
      after: ' now carries assets that were not shown when it was selected. Confirm a funding UTXO again.',
    });
    expect(provider.requests).toEqual([]);
    expect(io!.broadcasts).toEqual([]);
  });
});

// SEAM TEST, load-bearing: change below the dust floor is shown as the SDK's
// "Leftover to the miners" with the amount the SDK reports absorbed into the
// fee (CandidateFeeRow.absorbedSubDustSats), never as a "Change back to you"
// row (FORM-CONCEPT "Cost line"). The SDK counts as absorbed what the fee pays
// over the rate at the size of the transaction it built. The coins are sized
// from the page's own first answer, the network fee with a change output (F1).
describe('Mint: change too small to send back is the leftover to the miners', () => {
  it('a coin of 546 + the with-change fee + 100 sat shows "Leftover to the miners" with the SDK\'s absorbed amount', async () => {
    const big = fundingCoin(200_000, 0x71);
    const first = await mount({ coins: [big] });
    io!.setOutput(outpointKey(big), cleanOutputFixture());
    await first.connect(testWallet(), 'auto');
    await first.until(() => first.fixture.componentInstance.mintCost() !== null, 'cost with change');
    const withChange = first.fixture.componentInstance.mintCost();
    if (!withChange) throw new Error('no cost line for the large coin');
    // Premise: the large coin returns change, so its fee is the with-change fee.
    expect(withChange.rows.map((r) => r.label)).toEqual([LEDGER_LABELS.networkFee, LEDGER_LABELS.newAsset('cat'), LEDGER_LABELS.change]);
    const feeWithChange = withChange.rows[0].sats;

    io!.restore();
    TestBed.resetTestingModule();
    const exact = fundingCoin(546 + feeWithChange + 100, 0x72);
    const m = await mount({ coins: [exact] });
    io!.setOutput(outpointKey(exact), cleanOutputFixture());
    await m.connect(testWallet(), 'auto');
    await m.until(() => m.fixture.componentInstance.mintCost() !== null, 'cost without change');
    const cost = m.fixture.componentInstance.mintCost();
    const absorbed = m.fixture.componentInstance.feeByOutpoint().get(outpointKey(exact))?.absorbedSubDustSats;
    if (!cost || absorbed == null) throw new Error('no cost line or no absorbed amount for the exact coin');
    // Premise from the SDK: the 100 sat of sub-dust change, and the dropped
    // change output's share of F1, are paid over the rate.
    expect(absorbed).toBeGreaterThan(100);
    // The leftover is a sub-row directly under the fee that contains it.
    expect(cost.rows.map((r) => [r.label, r.sub ?? false])).toEqual([
      [LEDGER_LABELS.networkFee, false], [LEDGER_LABELS.leftoverToMiners, true], [LEDGER_LABELS.newAsset('cat'), false]]);
    expect(cost.rows[1].sats).toBe(absorbed);
    // The network fee is the whole coin minus the cat: the leftover is counted in it.
    expect(cost.rows[0].sats).toBe(exact.value - 546);
    // The rows the person pays add up to "You pay"; the sub-row is not added again.
    expect(cost.rows.filter((r) => !r.sub && !r.back).reduce((a, r) => a + r.sats, 0)).toBe(cost.totalSats);
  });

  // A coin of exactly 546 + the with-change fee leaves change of 0: the SDK
  // builds it without a change output, so F1 pays over the rate at that size,
  // and the ledger names that as the leftover (never "Change back to you 0 sat").
  it('a coin of exactly 546 + the with-change fee shows the leftover the SDK reports', async () => {
    const big = fundingCoin(200_000, 0x73);
    const first = await mount({ coins: [big] });
    io!.setOutput(outpointKey(big), cleanOutputFixture());
    await first.connect(testWallet(), 'auto');
    await first.until(() => first.fixture.componentInstance.mintCost() !== null, 'cost with change');
    const feeWithChange = first.fixture.componentInstance.mintCost()?.rows[0].sats;
    if (feeWithChange === undefined) throw new Error('no cost line for the large coin');

    io!.restore();
    TestBed.resetTestingModule();
    const exact = fundingCoin(546 + feeWithChange, 0x74);
    const m = await mount({ coins: [exact] });
    io!.setOutput(outpointKey(exact), cleanOutputFixture());
    await m.connect(testWallet(), 'auto');
    await m.until(() => m.fixture.componentInstance.mintCost() !== null, 'cost without change');
    // Premise from the SDK: built without change, and F1 pays over the rate at the smaller size.
    expect(String(m.fixture.componentInstance.selectedRow()?.simulation.changeAmount)).toBe('0');
    const absorbed = m.fixture.componentInstance.feeByOutpoint().get(outpointKey(exact))?.absorbedSubDustSats;
    if (absorbed == null) throw new Error('no absorbed amount for the exact coin');
    expect(absorbed).toBeGreaterThan(0);
    const rows = m.fixture.componentInstance.mintCost()?.rows;
    expect(rows?.map((r) => [r.label, r.sub ?? false])).toEqual([
      [LEDGER_LABELS.networkFee, false], [LEDGER_LABELS.leftoverToMiners, true], [LEDGER_LABELS.newAsset('cat'), false]]);
    expect(rows?.[1].sats).toBe(absorbed);
    expect(rows?.filter((r) => !r.sub && !r.back).reduce((a, r) => a + r.sats, 0)).toBe(m.fixture.componentInstance.mintCost()?.totalSats);
  });
});

/*
 * Where the new cat lands (HQ money-path rule, "inform everywhere else"): an
 * inscription on the sat the new cat goes onto stays the wallet's own when
 * the cat is minted to its own ordinals address. The SDK says so in an info
 * line (`landingInfo`): no checkbox, not in the warning style, the button
 * enabled, and the funding notice does not name the same inscription again.
 */
describe('Mint: an inscription on the sat the new cat goes onto, staying yours', () => {
  it('shows the SDK\'s info line, no checkbox, the button enabled, and no second notice naming it', async () => {
    const coin = fundingCoin(30_000, 0xa1);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID], offset: 0 }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-landing-info') !== null && !m.cta().disabled, 'the info line beside an enabled button');

    const lines = [...m.el.querySelectorAll('[data-testid="mint-landing-info-line"]')].map((l) => text(l));
    expect(lines).toEqual([
      'The new cat is minted on the sat of Inscription eeeeeeee…eeeeeei0. It is not lost: it stays yours and now also carries the new cat.',
    ]);
    const info = m.q('mint-landing-info');
    expect(info?.classList.contains('c21-hint')).toBe(true);
    expect(info?.closest('.c21-notice, .c21-error')).toBeNull();
    expect(m.q('mint-consent-box')).toBeNull();
    expect(m.q('mint-consents')).toBeNull();
    expect(m.q('mint-asset-notice')).toBeNull();
  });
});

/*
 * An asset on the funding coin's last sat goes to the miner as fee: the fee
 * is the tail of the inputs (first in, first out), past the new cat's output
 * and the change. Leaving the wallet needs a box (HQ money-path rule, "warn
 * only where something of value may be lost"), on a separate-address wallet
 * too: the SDK's sentence above it, one unticked box with its statement, the
 * button off until it is ticked, and the notice no longer naming what the box
 * names.
 */
describe('Mint: an asset the build sends to the miner needs a box', () => {
  async function tailAsset(assets: Parameters<typeof coinAnswers>[1], seed: number) {
    const coin = fundingCoin(30_000, seed);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { ...assets, offset: coin.value - 1 }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-consent-box') !== null, 'the box for the asset that goes to the miner');
    return m;
  }

  it('an inscription: the SDK\'s sentence, its statement, the button off until the box is ticked', async () => {
    const m = await tailAsset({ inscriptions: [INSCRIPTION_ID] }, 0xb1);
    expect(textOf(m.q('mint-consent-reason'))).toBe(
      'The coin paying for this mint carries Inscription eeeeeeee…eeeeeei0, which leaves your wallet with this transaction. Confirm it below to use this coin.',
    );
    expect(m.el.querySelectorAll('[data-testid="mint-consent-box"]')).toHaveLength(1);
    expect(textOf(m.q('mint-consent-statement'))).toBe(keepNumbersOnOneLine(`I know that Inscription ${shortId(INSCRIPTION_ID)} goes to the miner as fee and is lost.`));
    const box = m.q('mint-consent-box') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(m.cta().disabled).toBe(true);
    expect(m.q('mint-asset-notice')).toBeNull();
    box.click();
    await m.until(() => !m.cta().disabled, 'the button enabled after the box is ticked');
  });

  /** Seam with the SDK: the click reads the coin again, finds other contents than the confirmed ones, and the page goes on from there. */
  it('the coin changes between tick and click: the new list once, unticked, no error line, and a new tick mints', async () => {
    const m = await tailAsset({ inscriptions: [INSCRIPTION_ID] }, 0xb3);
    const boxes = () => [...m.el.querySelectorAll<HTMLInputElement>('[data-testid="mint-consent-box"]')];
    const statements = () => [...m.el.querySelectorAll('[data-testid="mint-consent-statement"]')].map(textOf);
    const coin = fundingCoin(30_000, 0xb3);
    provider = installFakeCat21Provider();
    const first = statements();
    boxes()[0].click();
    await m.until(() => !m.cta().disabled, 'the button enabled after the box is ticked');
    const token = m.orch.getSnapshot().assetConsentRequests[0].token;

    const added = `${'d'.repeat(64)}i0`;
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID, added], offset: coin.value - 1 }));
    m.cta().click();
    await m.until(() => m.orch.getSnapshot().assetConsentRequests.some((r) => r.token !== token), 'the list the click found');
    expect(provider.requests).toEqual([]);
    const told = m.orch.getSnapshot().actionInputRefusal!.userMessage;
    expect(m.el.textContent!.split(told)).toHaveLength(2);
    expect(m.q('mint-error')).toBeNull();
    expect(statements()).not.toEqual(first);
    expect(statements().join(' ')).toContain(shortId(added));
    expect([...m.el.querySelectorAll('[data-testid="mint-consent-counts"]')].map(textOf).join(' ')).toContain(added);
    expect(boxes().map((b) => b.checked)).not.toContain(true);
    expect(m.cta().disabled).toBe(true);

    for (const [i] of boxes().entries()) {
      boxes()[i].click();
      await m.until(() => m.orch.getSnapshot().previewUpToDate, 'the preview after the tick');
    }
    await m.until(() => !m.cta().disabled, 'the button enabled after the new tick');
    m.cta().click();
    await m.until(() => provider!.requests.length > 0, 'the wallet asked to sign');
    expect(provider.requests).toHaveLength(1);
  });

  it('a cat: named "Cat #2" in the sentence and the statement', async () => {
    const CAT_ID = parseCatId('c'.repeat(64));
    const m = await tailAsset({ cats: [{ catId: CAT_ID, number: 2 }] }, 0xb2);
    expect(textOf(m.q('mint-consent-reason'))).toBe(
      'The coin paying for this mint carries Cat #2, which leaves your wallet with this transaction. Confirm it below to use this coin.',
    );
    expect(textOf(m.q('mint-consent-statement'))).toBe(keepNumbersOnOneLine('I know that Cat #2 goes to the miner as fee and is lost.'));
    expect(m.cta().disabled).toBe(true);
    expect(m.q('mint-asset-notice')).toBeNull();
  });
});

describe('Mint: a tick ends with its request', () => {
  type Mounted = Awaited<ReturnType<typeof mount>>;
  it.each<[string, (m: Mounted) => void]>([
    ['another account and back', (m) => { m.wallets.connectedWalletSubject.next(OTHER_ACCOUNT); m.fixture.detectChanges(); m.wallets.connectedWalletSubject.next(testWallet()); }],
    ['an empty form', (m) => { m.fixture.componentInstance.mintAnother(); }],
  ])('%s: the same request comes back unticked, and the button waits for the tick', async (_what, leaveAndReturn) => {
    const coin = fundingCoin(30_000, 0xa5);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID], offset: coin.value - 1 }));
    await m.connect(testWallet(), 'asset-notice');
    const box = () => m.q('mint-consent-box') as HTMLInputElement;
    await m.until(() => box() !== null, 'the box');
    const token = m.orch.getSnapshot().assetConsentRequests[0].token;
    box().click();
    await m.until(() => !m.cta().disabled, 'an enabled button');
    leaveAndReturn(m);
    await m.until(() => box() !== null && m.orch.getSnapshot().previewUpToDate, 'the box again');
    expect(m.orch.getSnapshot().assetConsentRequests[0].token).toBe(token);
    expect(box().checked).toBe(false);
    expect(m.cta()?.disabled ?? true).toBe(true);
    box().click();
    await m.until(() => !m.cta().disabled, 'an enabled button after the tick');
  });
});

/**
 * Seam to the SDK's spent-coin refusal (`outpoint-spent`), with electrs'
 * captured mempool-spend answer under the production URL form
 * (`<mempool>/api/tx/<txid>/outspend/<vout>`): the page names it when the
 * person picks the coin, offers no box that lifts it, and keeps the button off.
 */
describe('Mint: a funding coin already spent in the mempool', () => {
  it('a deliberate pick shows the SDK sentence, no box, the button off; the outspend is read under /api', async () => {
    const clean = fundingCoin(100_000, 0xb7);
    const gone = fundingCoin(60_000, 0xb8);
    const m = await mount({ coins: [clean, gone] });
    io!.setCoinAnswers(coinAnswers(clean));
    io!.setCoinAnswers(coinAnswers(gone, { inscriptions: [INSCRIPTION_ID] }));
    io!.setOutspend(`${gone.txid}:${gone.vout}`, OUTSPEND_ANSWERS.mempool);
    await m.connect(testWallet(), 'auto');
    await m.until(() => !m.cta().disabled, 'the clean coin mints');
    (m.q(`utxo-pick-override-${gone.txid}`) as HTMLInputElement).click();
    await m.until(() => m.q('mint-consent-reason') !== null, 'the refusal sentence');
    expect(textOf(m.q('mint-consent-reason'))).toBe('This coin has already been spent, so it is not used.');
    expect(m.q('mint-consent-box')).toBeNull();
    expect(m.cta().disabled).toBe(true);
    expect(io!.calls).toContain(`${FUNDING_TEST_CONFIG.mempoolApiUrl}/api/tx/${gone.txid}/outspend/${gone.vout}`);
    expect(io!.unexpected).toEqual([]);
  });
});

describe('Mint: what is counted is listed, at the sentence that counts it', () => {
  async function picked(offset: (value: number) => number, seed: number) {
    const coin = fundingCoin(30_000, seed);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: inscriptionIds(12), offset: offset(coin.value) }));
    await m.connect(testWallet(), 'expert-required');
    // Never spent by itself: no coin is chosen and the button is off until the person picks it.
    expect(m.fixture.componentInstance.resolvedFundingUtxo()).toBeNull();
    expect(m.cta().disabled).toBe(true);
    expect(m.q('mint-funding-expert-required')?.getAttribute('data-cause')).toBe('many-assets');
    expect(textOf(m.q('mint-expert-list-line'))).toBe('Pick one of the coins below to pay with it, or send plain bitcoin to your payment address.');
    (m.q(`utxo-pick-override-${coin.txid}`) as HTMLInputElement).click();
    return m;
  }
  const sorted = (lists: ReturnType<typeof openCounts>) => lists.map((l) => l.items.map((i) => i.title).sort());

  it('twelve inscriptions for the miner: the sentence above the box and the box each have the list, the box unticked', async () => {
    const m = await picked((value) => value - 1, 0xd4);
    await m.until(() => m.q('mint-consent-box') !== null, 'the box');
    const open = (id: string) => openCounts(m.q(id), () => m.fixture.detectChanges());
    expect(textOf(m.q('mint-consent-reason'))).toContain('12\u00a0inscriptions');
    expect(sorted(open('mint-consent-reason-counts'))).toEqual([inscriptionIds(12)]);
    expect(textOf(m.q('mint-consent-statement'))).toContain('12\u00a0inscriptions');
    expect(sorted(open('mint-consent-counts'))).toEqual([inscriptionIds(12)]);
    expect((m.q('mint-consent-box') as HTMLInputElement).checked).toBe(false);
    expect(m.cta().disabled).toBe(true);
    // The coin is chosen and waits for the box: nothing asks for a choice any more, and its card stays marked.
    expect(m.q('mint-funding-expert-required')).toBeNull();
    expect(m.q('mint-expert-list-line')).toBeNull();
    expect(m.el.querySelectorAll('.utxo-row-selected').length).toBe(1);
  });

  it('twelve inscriptions on the sat the new cat goes onto: picked by hand, then the information line has the list, no box, and the button is on', async () => {
    const m = await picked(() => 0, 0xd5);
    await m.until(() => m.q('mint-landing-info-line') !== null, 'the information line');
    const lists = openCounts(m.q('mint-landing-info-counts'), () => m.fixture.detectChanges());
    expect(sorted(lists)).toEqual([inscriptionIds(12)]);
    expect(textOf(m.q('mint-landing-info-line'))).toContain(lists[0].label);
    expect(m.q('mint-consent-box')).toBeNull();
    await m.until(() => !m.cta().disabled, 'the button is on');
    expect(m.q('mint-expert-list-line')).toBeNull();
  });

  it('what stays yours is told while the box is still open, beside it and not inside it', async () => {
    const coin = fundingCoin(30_000, 0xd7);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID], offset: coin.value - 1, firstSat: BLOCK_9_FIRST_SAT }));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-consent-box') !== null, 'the box');
    expect((m.q('mint-consent-box') as HTMLInputElement).checked).toBe(false);
    const info = m.q('mint-landing-info-line');
    expect(textOf(info)).toContain('The rare sat is not lost: it stays yours');
    expect(info?.closest('app-asset-consent, [data-testid="mint-consents"]')).toBeNull();
    expect(textOf(m.q('mint-consent-statement'))).not.toContain('rare sat');
  });
});

// Regtest block 9's first sat, an uncommon sat (5 000 000 000 sat subsidy per block).
const BLOCK_9_FIRST_SAT = 45_000_000_000;

describe('Mint: a rare sat on the sat the new cat goes onto, staying yours', () => {
  async function landingLines(assets: Parameters<typeof coinAnswers>[1]) {
    const coin = fundingCoin(30_000, 0xa2);
    const m = await mount({ coins: [coin] });
    io!.setCoinAnswers(coinAnswers(coin, assets));
    await m.connect(testWallet(), 'asset-notice');
    await m.until(() => m.q('mint-landing-info') !== null && !m.cta().disabled, 'the info line beside an enabled button');
    // textOf keeps the SDK's no-break space in "block 9".
    return { m, lines: [...m.el.querySelectorAll('[data-testid="mint-landing-info-line"]')].map((l) => textOf(l)) };
  }

  it('alone: one info line names the rare sat, no checkbox, and no notice names it again', async () => {
    const { m, lines } = await landingLines({ firstSat: BLOCK_9_FIRST_SAT });
    expect(lines).toEqual([
      'The new cat is minted on the uncommon sat from block 9. The rare sat is not lost: it stays yours and now carries the new cat.',
    ]);
    expect(m.q('mint-consent-box')).toBeNull();
    expect(m.q('mint-asset-notice')).toBeNull();
  });

  it('under an inscription: one info line names both, and no notice names either again', async () => {
    const { m, lines } = await landingLines({ inscriptions: [INSCRIPTION_ID], offset: 0, firstSat: BLOCK_9_FIRST_SAT });
    expect(lines).toEqual([
      'The new cat is minted on the sat of Inscription eeeeeeee…eeeeeei0, which is also the uncommon sat from block 9. Neither is lost: both stay yours, and the sat now also carries the new cat.',
    ]);
    expect(m.q('mint-consent-box')).toBeNull();
    expect(m.q('mint-asset-notice')).toBeNull();
  });
});

describe('Mint: a wallet that does not answer', () => {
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
    expect(m.fixture.componentInstance.askingWallet()).toBe(false);
    m.fixture.componentInstance['snap'].update((snap) => ({ ...snap, state: 'minting' }));
    m.fixture.detectChanges();
    expect(m.fixture.componentInstance.askingWallet()).toBe(true);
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
    el: m.el, settle, sign, errorId: 'mint-error',
    requests: () => provider!.requests.length,
    cta: m.cta,
    refill: () => m.until(() => m.cta() !== null && !m.cta().disabled, 'an enabled button'),
    changeWallet: (w) => m.wallets.connectedWalletSubject.next(w),
    askingWallet: () => m.fixture.componentInstance.askingWallet(),
  };
  return { m, page };
}

describe('Mint: the wallet leaves while it is asked to sign', () => {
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

describe('Mint: the wallet disconnects while the signed mint is on its way', () => {
  it('nothing can be given up any more, and the page ends in the success view with the transaction', async () => {
    const coin = fundingCoin(200_000, 0xd9);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await m.connect(testWallet(), 'auto');
    await m.until(() => !m.cta().disabled, 'an enabled button');
    // The node takes its time to answer the broadcast.
    const answered = globalThis.fetch;
    let answer: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await answered(input, init);
      if (init?.method === 'POST') await slow;
      return response;
    }) as typeof fetch;
    try {
      m.cta().click();
      await m.until(() => io!.broadcasts.length === 1, 'the broadcast');
      m.wallets.connectedWalletSubject.next(null);
      m.fixture.detectChanges();
      expect(m.fixture.componentInstance.askingWallet()).toBe(true);
      expect(m.q('request-left-open')).toBeNull();
      answer();
      await m.until(() => m.q('mint-success') !== null, 'the success view');
    } finally {
      globalThis.fetch = answered;
    }
    const tx = btc.Transaction.fromRaw(hex.decode(io!.broadcasts[0]!), { allowUnknownOutputs: true });
    expect(m.q('mint-success')?.querySelector(`a[href*="${tx.id}"]`)).not.toBeNull();
    expect(m.q('wallet-left')).toBeNull();
  });
});

/** The SDK's sentence while only the change of an own transaction could pay. */
const WAIT_FOR_BLOCK = 'A transaction you sent from this page is not confirmed yet, and your other coins do not cover this one. Wait for the next block, then try again.';

describe('Mint: a second mint uses the coins the wallet has now', () => {
  let small: TxnOutput;
  let large: TxnOutput;
  beforeEach(() => { small = fundingCoin(30_000, 0x81); large = fundingCoin(60_000, 0x82); });
  const spent = (i: number): string => {
    const tx = btc.Transaction.fromRaw(hex.decode(io!.broadcasts[i]!), { allowUnknownOutputs: true });
    return Array.from({ length: tx.inputsLength }, (_, n) => `${hex.encode(tx.getInput(n).txid!)}:${tx.getInput(n).index}`).join();
  };

  /** One mint is clicked; from then on the server names only `large`. */
  async function firstMint(end: 'mint-success' | 'unsure-send') {
    const m = await mount({ coins: [small, large] });
    for (const coin of [small, large]) io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await m.connect(testWallet(), 'auto');
    await m.until(() => !m.cta().disabled, 'an enabled button');
    if (end === 'unsure-send') io!.refuseBroadcast('<html>502 Bad Gateway</html>', 502);
    m.cta().click();
    await m.until(() => m.q(end) !== null, end);
    expect(spent(0)).toBe(outpointKey(small));
    io!.setUtxos(TEST_PAYMENT_ADDRESS, [large]);
    return { ...m, read: jest.spyOn(TestBed.inject(Cat21Service), 'getUtxos') };
  }

  it('there is no button until they are read, then the mint spends one of them', async () => {
    const m = await firstMint('mint-success');
    const answer = new Subject<TxnOutput[]>();
    m.read.mockReturnValueOnce(answer);
    m.fixture.componentInstance.mintAnother();
    m.fixture.componentInstance.onFeeRateChange(5);
    await new Promise((r) => setTimeout(r, 50));
    m.fixture.detectChanges();
    expect(m.read).toHaveBeenCalledTimes(1);
    expect(text(m.q('mint-loading'))).toBe('Checking your coins…');
    expect(m.cta()).toBeNull();
    expect(m.fixture.componentInstance.canMint()).toBe(false);

    answer.next([large]);
    answer.complete();
    await m.until(() => m.cta() !== null && !m.cta().disabled, 'an enabled button');
    m.cta().click();
    await m.until(() => m.q('mint-success') !== null, 'the second mint');
    expect(spent(1)).toBe(outpointKey(large));
    expect(io!.unexpected).toEqual([]);
  });

  it('the server still lists the coin of the first mint: the second spends the other one, at the rate the page sets itself', async () => {
    const m = await firstMint('mint-success');
    io!.setUtxos(TEST_PAYMENT_ADDRESS, [small, large]);
    m.fixture.componentInstance.mintAnother();
    await m.until(() => m.cta() !== null && !m.cta().disabled, 'an enabled button');
    m.cta().click();
    await m.until(() => m.q('mint-success') !== null, 'the second mint');
    expect(spent(1)).toBe(outpointKey(large));
  });

  it('the change of the first mint is all there is: the page says to wait for the block, and offers no mint', async () => {
    const m = await firstMint('mint-success');
    io!.setUtxos(TEST_PAYMENT_ADDRESS, [small]);
    m.fixture.componentInstance.mintAnother();
    await m.until(() => m.q('mint-no-utxos') !== null, 'the sentence');
    expect(text(m.q('mint-no-utxos'))).toBe(WAIT_FOR_BLOCK);
    expect(m.fixture.componentInstance.canMint()).toBe(false);
    expect(m.cta()?.disabled ?? true).toBe(true);
    expect(io!.broadcasts).toHaveLength(1);
  });

  it('starting over after an unclear answer keeps the coin of the first mint', async () => {
    const m = await firstMint('unsure-send');
    m.fixture.componentInstance.mintAnother();
    m.fixture.componentInstance.onFeeRateChange(5);
    await m.until(() => m.cta() !== null && !m.cta().disabled, 'an enabled button');
    expect(m.read).not.toHaveBeenCalled();
    m.cta().click();
    await m.until(() => io!.broadcasts.length === 2, 'the second mint');
    expect(spent(1)).toBe(outpointKey(small));
  });
});

/**
 * The server's answer does not show whether the mint went out (a 502 from the
 * edge). Signing again could pay twice, so the page offers no button and asks
 * our node for the transaction instead.
 */
describe('Mint: a send without a clear answer', () => {
  async function unclear(carries: 'nothing' | 'an inscription' = 'nothing', browserKeeps = true) {
    const coin = fundingCoin(30_000, 0x7b);
    const m = await mount({ coins: [coin] });
    if (carries === 'nothing') io!.setOutput(outpointKey(coin), cleanOutputFixture());
    else io!.setCoinAnswers(coinAnswers(coin, { inscriptions: [INSCRIPTION_ID] }));
    provider = installFakeCat21Provider();
    await m.connect(testWallet(), carries === 'nothing' ? 'auto' : 'asset-notice');
    await m.until(() => !m.cta().disabled, 'an enabled button');
    expect(m.q('mint-asset-notice') !== null).toBe(carries === 'an inscription');
    if (!browserKeeps) m.history.storage.save = () => { throw new DOMException('full', 'QuotaExceededError'); };
    io!.refuseBroadcast('<html>502 Bad Gateway</html>', 502);
    m.cta().click();
    await m.until(() => m.q('unsure-send') !== null, 'the notice');
    const txid = btc.Transaction.fromRaw(hex.decode(io!.broadcasts[0]!), { allowUnknownOutputs: true }).id;
    return { ...m, txid };
  }

  it("names the transaction, offers no mint button, not even once the wallet's coins are read again, and keeps the signed mint in the browser", async () => {
    const m = await unclear();
    expect(text(m.q('unsure-send-txid'))).toBe(m.txid);
    expect(m.q('mint-error')).toBeNull();
    expect(m.cta()).toBeNull();

    await m.orch.refreshUtxos();
    await m.until(() => m.orch.getSnapshot().previewUpToDate, 'a new price');
    expect(m.orch.getSnapshot()).toMatchObject({ state: 'error', failureCode: 'broadcast-outcome-unknown' });
    expect(m.cta()).toBeNull();
    expect(m.fixture.componentInstance.canMint()).toBe(false);

    expect(await m.history.storage.load()).toEqual([expect.objectContaining({
      kind: 'cat-mint', status: 'pending', payer: testWallet().paymentAddress, recipients: [testWallet().ordinalsAddress], tx: { txid: m.txid, hex: io!.broadcasts[0] },
    })]);
    expect(io!.broadcasts).toHaveLength(1);
  });

  const keptBy = (m: { fixture: ComponentFixture<Mint> }) =>
    (m.fixture.debugElement.query(By.directive(UnsureSendNotice)).componentInstance as UnsureSendNotice).kept();

  it('the notice can have the signed mint looked into, because this browser keeps it', async () => {
    const m = await unclear();
    const kept = keptBy(m)!;
    expect(await firstValueFrom(kept.check(m.txid))).not.toBeNull();
    expect(await firstValueFrom(kept.check('77'.repeat(32)))).toBeNull();
  });

  it('a mint the browser could not keep is not found, so it is not offered to be sent again', async () => {
    const m = await unclear('nothing', false);
    expect(await firstValueFrom(keptBy(m)!.check(m.txid))).toBeNull();
  });

  it('the wallet disconnects afterwards: the page still says that the mint may be out', async () => {
    const m = await unclear();
    m.wallets.connectedWalletSubject.next(null);
    await m.until(() => m.q('wallet-left') !== null, 'the sentence without a wallet');
    expect(text(m.q('wallet-left'))).toBe(m.orch.getSnapshot().userMessage);
    expect(text(m.q('wallet-left'))).toContain(BROADCAST_OUTCOME_UNKNOWN_LEAD);
  });

  it('once started over, the button is back', async () => {
    const m = await unclear();
    m.fixture.componentInstance.mintAnother();
    await m.until(() => m.cta() !== null, 'the button');
    expect(m.q('unsure-send')).toBeNull();
  });

  it('leaves no decision about the coin on the page', async () => {
    const m = await unclear('an inscription');
    expect(m.fixture.componentInstance.spentNoticeCoin()).not.toBeNull();
    expect(m.q('mint-asset-notice')).toBeNull();
  });
});

/** The node refuses the first try for its fee, which is an answer: nothing was sent. */
describe('Mint: refused for its fee, then sent with a higher one', () => {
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
    await m.until(() => m.q('mint-error') !== null, 'the refusal');
    expect(text(m.q('mint-error'))).toContain('Nothing was sent. Raise the fee rate and try again.');
    expect(m.cta().disabled).toBe(true);

    io!.acceptBroadcasts();
    const rate = m.q('fees-picker-manual-input') as HTMLInputElement;
    rate.value = '40';
    rate.dispatchEvent(new Event('input'));
    await m.until(() => !m.cta().disabled, 'an enabled button after the fee was raised');
    expect(m.q('mint-error')).toBeNull();

    m.cta().click();
    await m.until(() => m.q('mint-success') !== null, 'the success view');
    expect(io!.broadcasts).toHaveLength(2);
    expect(provider.requests).toHaveLength(2);
    expect(change(io!.broadcasts[1]!)).toBeLessThan(change(io!.broadcasts[0]!));
  });
});

describe('Mint: a mint without a clear answer stays on the page after its form is gone', () => {
  it('another wallet state and another view leave the note, closing it takes it away', async () => {
    const coin = fundingCoin(30_000, 0x7e);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await m.connect(testWallet(), 'auto');
    await m.until(() => !m.cta().disabled, 'an enabled button');
    io!.refuseBroadcast('<html>502 Bad Gateway</html>', 502);
    m.cta().click();
    await m.until(() => m.q('unsure-send') !== null, 'the notice of the form');
    await expectNoteOutlivesForm(m.fixture, m.wallets, io!.broadcasts[0]!);
  });
});

/** The wait is outside the form: nothing in it could be changed to make the next try work. */
describe('Mint: refused because too many transactions wait for a block', () => {
  it('the sentence stands there, the button stays on, and the next click sends', async () => {
    const coin = fundingCoin(200_000, 0x6f);
    const m = await mount({ coins: [coin] });
    io!.setOutput(outpointKey(coin), cleanOutputFixture());
    provider = installFakeCat21Provider();
    await m.connect(testWallet(), 'auto');
    await m.until(() => !m.cta().disabled, 'an enabled button');

    io!.refuseBroadcast(TOO_LONG_CHAIN);
    m.cta().click();
    await m.until(() => m.q('mint-error') !== null, 'the refusal');
    expect(text(m.q('mint-error'))).toContain(WAIT_FOR_ONE);
    expect(m.q('unsure-send')).toBeNull();
    expect(m.cta().disabled).toBe(false);

    io!.acceptBroadcasts();
    m.cta().click();
    await m.until(() => m.q('mint-success') !== null, 'the success view');
    expect(io!.broadcasts).toHaveLength(2);
  });
});
