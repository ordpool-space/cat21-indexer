/**
 * @test-kind unit
 * Real:   Mint component with its real template and children (FeesPicker, UtxoPicker, DroppedSelectionNotice,
 *         FundingAssetList, SingleAddressNote, WalletConnect); the SDK Cat21MintOrchestrator on the production
 *         port wiring (cat21OrchestratorPorts, 'derive'), the SDK Cat21Service and UtxoContentScanner,
 *         recommendFunding and describeFundingPick
 * Faked:  fetch (testing/funding-fetch.fixtures): electrs' UTXO list (fundingCoin rows built on
 *         electrsConfirmedUtxoFixture, ordpool-sdk/testing), the fee tiers (preciseFeesFixture, ordpool-sdk)
 *         and ord + cat21-ord /output (cleanOutputFixture, inscribedOutputFixture, ordpool-sdk)
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         HttpClient -> HttpTestingController (PriceService and the wallet-connect services; nothing answered)
 * Proves: a picked coin that no longer covers at a raised fee rate, or that leaves the wallet, is named in a
 *         notice with its reason and remedy, the summary and the picker's ✓ show the coin the SDK spends
 *         instead, and the CTA follows the SDK's verdict on that coin (enabled on a clean replacement, disabled
 *         when nothing replaces it, and while a recompute is in flight); a new pick clears the notice; with no pick a
 *         rate change shows none
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { Cat21MintOrchestrator, Cat21Service, Network, TxnOutput, UtxoContentScanner, WalletInfo, WalletService, outpointKey, formatSatAmount } from 'ordpool-sdk';

import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';
import { cat21OrchestratorPorts } from '../../shared/cat21-orchestrator-ports';
import { Mint } from './mint';
import { FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch } from '../../testing/funding-fetch.fixtures';
import { WalletServiceStub } from '../../testing/wallet.fixtures';
import { TEST_PAYMENT_ADDRESS, fundingCoin, oneAddressTestWallet, testWallet } from '../../testing/test-wallet.fixtures';
import { shortId } from '../../testing/short-id';
import { cleanOutputFixture, inscribedOutputFixture } from 'ordpool-sdk/testing';
import { memoryHistory, quietOpenSends } from '../../testing/orchestrator-ports.fixtures';

const INSCRIPTION_ID = `${'e'.repeat(64)}i0`;
/** Covers the mint at the seeded 2 sat/vB, not at 50. */
const SMALL = fundingCoin(2_000, 0x91);
/** Covers the mint at every rate these cases set. */
const LARGE = fundingCoin(200_000, 0x92);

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

afterEach(() => {
  io?.restore();
  io = null;
});

async function mount(coins: TxnOutput[]) {
  io = installFundingFetch();
  io.setUtxos(TEST_PAYMENT_ADDRESS, coins);
  for (const c of coins) io.setOutput(outpointKey(c), cleanOutputFixture());
  const cat21 = new Cat21Service(FUNDING_TEST_SERVICE_CONFIG, Network.Mainnet);
  const scanner = new UtxoContentScanner(FUNDING_TEST_CONFIG);
  // The orchestrator's scan port is the page's scanner behind a gate a case can
  // close, to hold a recompute in flight.
  const gate = { held: Promise.resolve(), open: () => undefined as void };
  const holdScans = () => {
    let open!: () => void;
    gate.held = new Promise<void>((r) => { open = r; });
    gate.open = open;
  };
  const orch = new Cat21MintOrchestrator({
    ...cat21OrchestratorPorts(cat21, FUNDING_TEST_CONFIG, Network.Mainnet, 'derive'),
    history: memoryHistory(),
    openSends: quietOpenSends(),
    scan: { classify: async (outpoint: string) => { await gate.held; return scanner.classify(outpoint); } },
  });
  const wallets = new WalletServiceStub();

  await TestBed.configureTestingModule({
    imports: [Mint],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: cat21Config, useValue: FUNDING_TEST_CONFIG },
      { provide: bitcoinNetwork, useValue: Network.Mainnet },
      { provide: Cat21Service, useValue: cat21 },
      { provide: UtxoContentScanner, useValue: scanner },
      { provide: WalletService, useValue: wallets },
      { provide: Cat21MintOrchestrator, useValue: orch },
    ],
  }).compileComponents();

  const fixture: ComponentFixture<Mint> = TestBed.createComponent(Mint);
  const component = fixture.componentInstance;
  const el: HTMLElement = fixture.nativeElement;
  fixture.detectChanges();

  async function until(done: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + UNTIL_MS;
    for (;;) {
      fixture.detectChanges();
      if (done()) return;
      if (Date.now() >= deadline) break; // after the look, so a slow machine's last state still counts
      await new Promise((r) => setTimeout(r, 0));
    }
    throw new Error(`never reached: ${what} (resolved status ${component.resolvedFundingStatus()})`);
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
  const spends = (c: TxnOutput) => component.resolvedFundingUtxo()?.txid === c.txid && component.resolvedFundingStatus() === 'ready';
  /** The outpoint the summary's Source row shows. */
  const summarySource = () => text(el.querySelector('[data-testid="cost-paid-from"]'));
  const summarySourceTitle = () =>
    el.querySelector('[data-testid="cost-paid-from"]')?.getAttribute('title') ?? null;
  /** The txid of the picker row marked ✓. */
  const checkedRow = () => (openList(), el).querySelector('.utxo-row-selected')?.getAttribute('data-testid') ?? null;

  /** Connect `w` and wait for the SDK to settle on a coin at the seeded rate. */
  async function connect(w: WalletInfo, first: TxnOutput): Promise<void> {
    wallets.connectedWalletSubject.next(w);
    await until(() => spends(first), `spends ${first.value}`);
  }

  /** Click the picker's Pick button on `c`, as the person does. */
  async function pick(c: TxnOutput): Promise<void> {
    openList();
    (el.querySelector(`input[data-testid="utxo-pick-${c.txid}"]`) as HTMLButtonElement).click();
    await until(() => component.selectedUtxo()?.txid === c.txid && component.resolvedFundingStatus() !== 'scanning', `picked ${c.value}`);
  }

  /** Type a fee rate into the picker's manual field. */
  function enterRate(rate: number): void {
    const input = q('fees-picker-manual-input') as HTMLInputElement;
    input.value = String(rate);
    input.dispatchEvent(new Event('input'));
  }

  /** Type a fee rate and wait for the SDK's verdict at it. */
  async function typeRate(rate: number): Promise<void> {
    enterRate(rate);
    await until(() => component.feeRate() === rate && component.resolvedFundingStatus() !== 'scanning', `rate ${rate}`);
  }

  return { fixture, component, el, orch, until, connect, pick, enterRate, typeRate, holdScans, gate, q, cta, spends, summarySource, summarySourceTitle, checkedRow, openList };
}

// The family's mint sentence (ordpool.space reads the same): one sentence,
// then "Why?", behind which the explanation and where the cat lands.
describe('Mint: the lede', () => {
  it('reads "Mint a cat for only the network fee. Why?", the ordinals-address sentence behind "Why?"', async () => {
    const m = await mount([SMALL]);
    const lede = m.el.querySelector('[data-testid="mint-lede"]');
    const why = m.el.querySelector('[data-testid="mint-why"]') as HTMLDetailsElement;
    expect(why.open).toBe(false);
    expect(text(why.querySelector('summary'))).toBe('Why?');
    expect(text(lede)?.startsWith('Mint a cat for only the network fee. Why?')).toBe(true);
    expect(text(why)).toContain('The cat goes to your ordinals address once the transaction confirms.');
    expect(text(why)).toContain('reveals a cat, so your wallet signs one small transaction to yourself and pays the miners, nobody else.');
  });
});

// HQ FORM-CONCEPT.md: "Change" in the cost line is the one way into the coin
// list while a clean coin pays. The form shows no list and no fold until then;
// the list opens under a small heading ("Pay from"), with no fold of its own.
describe('Mint: the coin list opens through "Change"', () => {
  it('a clean coin pays: no coin list and no fold; "Change" opens the list under its heading', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);

    const change = m.el.querySelector('[data-testid="cost-change-coin"]') as HTMLButtonElement;
    expect(change.textContent?.trim()).toBe('Change');
    expect(m.el.querySelectorAll('[data-testid="mint-expert"], details.coin-list-panel').length).toBe(0);

    change.click();
    m.fixture.detectChanges();
    const list = m.el.querySelector('[data-testid="mint-expert"]');
    expect(list?.querySelector('h2')?.textContent?.trim()).toBe('Pay from');
    expect(list?.querySelectorAll('[data-testid="utxo-picker-list"] .coin-card').length).toBe(2);
    expect(m.el.querySelectorAll('details.coin-list-panel, [data-testid="mint-expert"] summary').length).toBe(0);
    expect(io!.unexpected).toEqual([]);
  });
});

describe('Mint: a replaced pick is named (droppedSelection)', () => {

  it('below-requirement: the picked coin no longer covers at 50 sat/vB; the notice names it, the mint spends the other coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    expect(m.q('mint-dropped-selection')).toBeNull();

    await m.typeRate(50);
    await m.until(() => m.spends(LARGE), 'spends the large coin');

    const notice = m.q('mint-dropped-selection');
    expect(notice?.getAttribute('data-reason')).toBe('below-requirement');
    expect(text(notice)).toBe(
      'The coin you picked no longer covers this action at this fee rate, so it was replaced.',
    );
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
    expect(m.checkedRow()).toBe(`utxo-row-${LARGE.txid}-0`);
    expect(m.cta().disabled).toBe(false);
    expect(m.q('mint-expert')?.querySelector('[data-testid="utxo-picker-list"]')).not.toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('gone: the picked coin leaves the wallet; the notice names it, the mint spends the other coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(LARGE);

    io!.setUtxos(TEST_PAYMENT_ADDRESS, [SMALL]);
    await m.orch.refreshUtxos();
    await m.until(() => m.spends(SMALL), 'spends the small coin');

    const notice = m.q('mint-dropped-selection');
    expect(notice?.getAttribute('data-reason')).toBe('gone');
    expect(text(notice)).toBe('The coin you picked is no longer in the wallet, so it was replaced.');
    expect(m.summarySource()).toBe(`${shortId(SMALL.txid)}:0`);
    expect(m.summarySourceTitle()).toBe(`${SMALL.txid}:0`);
    expect(m.checkedRow()).toBe(`utxo-row-${SMALL.txid}-0`);
    expect(m.cta().disabled).toBe(false);
  });

  it('gone with nothing to replace it: the notice stays, no coin is spent and the CTA is disabled', async () => {
    // One-address wallet: the remaining coin carries an inscription, which the
    // SDK will not spend on its own, so the drop resolves to no coin at all.
    const dirty = fundingCoin(150_000, 0x93);
    const m = await mount([LARGE, dirty]);
    io!.setOutput(outpointKey(dirty), inscribedOutputFixture(INSCRIPTION_ID));
    await m.connect(oneAddressTestWallet(), LARGE);
    await m.pick(LARGE);

    io!.setUtxos(TEST_PAYMENT_ADDRESS, [dirty]);
    await m.orch.refreshUtxos();
    await m.until(() => m.component.resolvedFundingStatus() === 'expert-required', 'expert-required');

    expect(m.q('mint-dropped-selection')?.getAttribute('data-reason')).toBe('gone');
    expect(m.component.resolvedFundingUtxo()).toBeNull();
    expect(m.q('mint-summary-section')).toBeNull();
    expect(m.cta().disabled).toBe(true);
  });

  it('a new pick clears the notice', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    await m.typeRate(50);
    await m.until(() => m.q('mint-dropped-selection') !== null, 'notice shown');

    await m.pick(LARGE);

    expect(m.q('mint-dropped-selection')).toBeNull();
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
  });

  it('with no pick, a rate change that moves the SDK to another coin shows no notice', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);

    await m.typeRate(50);
    await m.until(() => m.spends(LARGE), 'spends the large coin');

    expect(m.component.droppedSelection()).toBeNull();
    expect(m.q('mint-dropped-selection')).toBeNull();
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
  });

  it('while the SDK re-prices after a rate change, the CTA waits for its verdict', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    expect(m.cta().disabled).toBe(false);

    m.holdScans();
    m.enterRate(3);
    // Locked in the same tick as the input: a click right after raising the
    // rate never reaches the orchestrator with the previous rate's coin.
    expect(m.component.feeRate()).toBe(3);
    expect(m.component.resolvedFundingStatus()).toBe('scanning');
    expect(m.component.canMint()).toBe(false);
    m.fixture.detectChanges();
    expect(m.cta().disabled).toBe(true);
    expect(m.cta().textContent?.trim()).toBe('Checking…');

    m.gate.open();
    await m.until(() => m.spends(SMALL), 'verdict at 3 sat/vB');
    expect(m.cta().disabled).toBe(false);
    // The label carries the price at the new rate.
    const total = m.component.mintCost()!.totalSats;
    expect(m.cta().textContent?.trim()).toBe(`Mint for ${formatSatAmount(total)}`);
  });

  // The SDK's guard (assertPinnedFundingResolved) REFUSES a mint click while a
  // dropped pin is still set, rather than silently spend the coin it would pick
  // instead. The page must catch that FundingSelectionChangedError, release the
  // pin and keep the refusal readable. Mutation: drop `setSelectedUtxo(null)`
  // from the handler and the pin stays set, so the release assertion goes red.
  it('FSCE: clicking Mint on a dropped pin is refused; the handler releases the pin and names the dropped coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    await m.typeRate(50); // SMALL no longer covers -> the pin is dropped
    await m.until(() => m.spends(LARGE), 'resolves to the large coin');
    expect(m.component.selectedUtxo()?.txid).toBe(SMALL.txid); // pin still set pre-click

    await m.component.mint(); // the SDK refuses this click (FSCE), nothing signed
    expect(m.component.selectedUtxo()).toBeNull(); // the stale pin is released at once
    expect(m.component.fundingReconfirm()?.outpoint).toEqual({ txid: SMALL.txid, vout: 0 });
    expect(m.component.fundingReconfirm()?.after).toContain('Confirm a funding UTXO again');

    // The pin release re-reads the coins through `loading-utxos`; once it settles
    // the panel shows the coin that would be spent now, and the sticky banner is
    // rendered beside it (what the next click confirms).
    await m.until(() => m.q('mint-funding-reconfirm') !== null, 'reconfirm banner shown');
    // The sentence names the dropped coin shortened, as a link that carries the full outpoint.
    expect(text(m.q('mint-funding-reconfirm'))).toContain(`The selected funding UTXO ${shortId(SMALL.txid)}:0 `);
    const coin = m.q('mint-funding-reconfirm')?.querySelector('a');
    expect(coin?.title).toBe(`${SMALL.txid}:0`);
    expect(coin?.getAttribute('href')).toBe(`https://ordpool.space/tx/${SMALL.txid}`);
    await m.until(() => m.spends(LARGE), 'resolves to the large coin after release');
  });
});
