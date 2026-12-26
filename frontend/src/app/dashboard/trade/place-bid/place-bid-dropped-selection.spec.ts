/**
 * @test-kind unit
 * Real:   PlaceBid component with its real template and children (FeesPicker, UtxoPicker,
 *         DroppedSelectionNotice, FundingAssetList, SingleAddressNote, WalletCapabilityNotice, WalletConnect); the
 *         SDK Cat21CreateBidOrchestrator on the production port wiring (cat21OrchestratorPorts, 'derive'), the
 *         SDK Cat21Service and UtxoContentScanner, recommendFunding and describeFundingPick; CatUtxoLookupService,
 *         OrdApiService, Cat21BidsService (none is asked anything here)
 * Faked:  fetch (testing/funding-fetch.fixtures): electrs' UTXO list (fundingCoin rows built on
 *         electrsConfirmedUtxoFixture, ordpool-sdk/testing), the fee tiers (preciseFeesFixture, ordpool-sdk)
 *         and ord + cat21-ord /output (cleanOutputFixture, inscribedOutputFixture, ordpool-sdk)
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         HttpClient -> HttpTestingController (nothing answered)
 *         The cat, seller payment address and price are set on the real orchestrator, as the page does after a
 *         lookup and the form inputs
 * Proves: a picked coin that no longer covers at a raised fee rate, or that leaves the wallet, is named in a
 *         notice with its reason and remedy, the summary's funding row and the picker's ✓ show the coin the SDK spends
 *         instead, and the CTA follows the SDK's verdict on that coin (enabled on a clean replacement, disabled
 *         when nothing replaces it, and while a recompute is in flight); a new pick clears the notice; with no pick a
 *         rate change shows none
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';

import { LEDGER_LABELS, BidTargetCat, Cat21CreateBidOrchestrator, Cat21Service, Network, TxnOutput, UtxoContentScanner, WalletInfo, WalletService, outpointKey, formatSatAmount } from 'ordpool-sdk';

import { bitcoinNetwork, cat21Config } from '../../../shared/sdk-tokens';
import { cat21OrchestratorPorts } from '../../../shared/cat21-orchestrator-ports';
import { PlaceBid } from './place-bid';
import { FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch } from '../../../testing/funding-fetch.fixtures';
import { memoryHistory, oneCatUtxo } from '../../../testing/orchestrator-ports.fixtures';
import { WalletServiceStub } from '../../../testing/wallet.fixtures';
import { TEST_PAYMENT_ADDRESS, fundingCoin, oneAddressTestWallet, testWallet } from '../../../testing/test-wallet.fixtures';
import { shortId } from '../../../testing/short-id';
import { cleanOutputFixture, inscribedOutputFixture } from 'ordpool-sdk/testing';

const INSCRIPTION_ID = `${'e'.repeat(64)}i0`;
/** The seller's cat on a real P2TR output whose key is not the test wallet's. */
const TARGET: BidTargetCat = {
  catNumber: 42,
  txid: 'aa'.repeat(32),
  vout: 0,
  value: 546,
  scriptPubKey: btc.p2tr(schnorr.getPublicKey(hex.decode('31'.repeat(32))), undefined, btc.NETWORK).script,
};
/** Where the seller wants to be paid: a real P2WPKH address of a seller key. */
const SELLER_PAYMENT_ADDRESS = btc.p2wpkh(secp256k1.getPublicKey(hex.decode('32'.repeat(32)), true), btc.NETWORK).address ?? '';
const PRICE = 21_000;
/** Covers price + cat value + fee at the seeded 2 sat/vB, not at 50. */
const SMALL = fundingCoin(23_000, 0xb1);
/** Covers price + cat value + fee at every rate these cases set. */
const LARGE = fundingCoin(200_000, 0xb2);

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
  const orch = new Cat21CreateBidOrchestrator({
    ...cat21OrchestratorPorts(cat21, FUNDING_TEST_CONFIG, Network.Mainnet, 'derive'),
    history: memoryHistory(),
    scan: { classify: async (outpoint: string) => { await gate.held; return scanner.classify(outpoint); } },
    // The cat UTXO holds its cat alone; this spec is about funding, not the cat UTXO check.
    catUtxoContent: { inspectCatUtxo: async (outpoint: string) => oneCatUtxo(outpoint, TARGET.catNumber) },
  });
  const wallets = new WalletServiceStub();

  await TestBed.configureTestingModule({
    imports: [PlaceBid],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: cat21Config, useValue: FUNDING_TEST_CONFIG },
      { provide: bitcoinNetwork, useValue: Network.Mainnet },
      { provide: Cat21Service, useValue: cat21 },
      { provide: UtxoContentScanner, useValue: scanner },
      { provide: WalletService, useValue: wallets },
      { provide: Cat21CreateBidOrchestrator, useValue: orch },
    ],
  }).compileComponents();

  const fixture: ComponentFixture<PlaceBid> = TestBed.createComponent(PlaceBid);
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
  const cta = () => el.querySelector('button[data-testid="place-bid-cta"]') as HTMLButtonElement;
  const spends = (c: TxnOutput) => component.resolvedFundingUtxo()?.txid === c.txid && component.resolvedFundingStatus() === 'ready';
  /** The outpoint the summary's Funding UTXO row shows. */
  const summarySource = () => text(q('cost-paid-from'));
  /** The txid of the picker row marked ✓. */
  const checkedRow = () => (openList(), el).querySelector('.utxo-row-selected')?.getAttribute('data-testid') ?? null;

  /** Connect `w`, fill the bid, and wait for the SDK to settle on a coin at the seeded rate. */
  async function connect(w: WalletInfo, first: TxnOutput): Promise<void> {
    wallets.connectedWalletSubject.next(w);
    await until(() => component.state() === 'ready', 'wallet ready');
    orch.setTargetCat(TARGET);
    component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    component.onPriceSatsChange(String(PRICE));
    await until(() => spends(first), `spends ${first.value}`);
  }

  /** Click the picker's Pick button on `c`, as the person does. */
  async function pick(c: TxnOutput): Promise<void> {
    openList();
    (el.querySelector(`input[data-testid="utxo-pick-${c.txid}"]`) as HTMLButtonElement).click();
    await until(() => orch.getSnapshot().selectedFundingUtxo?.txid === c.txid && component.resolvedFundingStatus() !== 'scanning', `picked ${c.value}`);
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

  return { fixture, component, el, orch, until, connect, pick, enterRate, typeRate, holdScans, gate, q, cta, spends, summarySource, checkedRow, openList };
}

describe('PlaceBid: a replaced pick is named (droppedSelection)', () => {

  it('below-requirement: the picked coin no longer covers at 50 sat/vB; the notice names it, the bid spends the other coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    expect(m.q('place-bid-dropped-selection')).toBeNull();

    await m.typeRate(50);
    await m.until(() => m.spends(LARGE), 'spends the large coin');

    const notice = m.q('place-bid-dropped-selection');
    expect(notice?.getAttribute('data-reason')).toBe('below-requirement');
    expect(text(notice)).toBe(
      'The coin you picked no longer covers this action at this fee rate, so it was replaced.',
    );
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
    expect(m.checkedRow()).toBe(`utxo-row-${LARGE.txid}-0`);
    expect(m.cta().disabled).toBe(false);
    expect(m.el.querySelector('[data-testid="place-bid-coin-list"] [data-testid="place-bid-funding-picker"]')).not.toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('gone: the picked coin leaves the wallet; the notice names it, the bid spends the other coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(LARGE);

    io!.setUtxos(TEST_PAYMENT_ADDRESS, [SMALL]);
    await m.orch.refreshUtxos();
    await m.until(() => m.spends(SMALL), 'spends the small coin');

    const notice = m.q('place-bid-dropped-selection');
    expect(notice?.getAttribute('data-reason')).toBe('gone');
    expect(text(notice)).toBe('The coin you picked is no longer in the wallet, so it was replaced.');
    expect(m.summarySource()).toBe(`${shortId(SMALL.txid)}:0`);
    expect(m.checkedRow()).toBe(`utxo-row-${SMALL.txid}-0`);
    expect(m.cta().disabled).toBe(false);
  });

  it('gone with nothing to replace it: the notice stays, no coin is spent and the CTA is disabled', async () => {
    // One-address wallet: the remaining coin carries an inscription, which the
    // SDK will not spend on its own, so the drop resolves to no coin at all.
    const dirty = fundingCoin(150_000, 0xb3);
    const m = await mount([LARGE, dirty]);
    io!.setOutput(outpointKey(dirty), inscribedOutputFixture(INSCRIPTION_ID));
    await m.connect(oneAddressTestWallet(), LARGE);
    await m.pick(LARGE);

    io!.setUtxos(TEST_PAYMENT_ADDRESS, [dirty]);
    await m.orch.refreshUtxos();
    await m.until(() => m.component.resolvedFundingStatus() === 'expert-required', 'expert-required');

    expect(m.q('place-bid-dropped-selection')?.getAttribute('data-reason')).toBe('gone');
    expect(m.component.resolvedFundingUtxo()).toBeNull();
    expect(m.q('cost-paid-from')).toBeNull();
    expect(m.cta().disabled).toBe(true);
  });

  it('a new pick clears the notice', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    await m.typeRate(50);
    await m.until(() => m.q('place-bid-dropped-selection') !== null, 'notice shown');

    await m.pick(LARGE);

    expect(m.q('place-bid-dropped-selection')).toBeNull();
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
  });

  it('with no pick, a rate change that moves the SDK to another coin shows no notice', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);

    await m.typeRate(50);
    await m.until(() => m.spends(LARGE), 'spends the large coin');

    expect(m.component.droppedSelection()).toBeNull();
    expect(m.q('place-bid-dropped-selection')).toBeNull();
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
    expect(m.component.canCreateBid()).toBe(false);
    m.fixture.detectChanges();
    expect(m.cta().disabled).toBe(true);
    expect(m.cta().textContent?.trim()).toBe('Checking…');

    m.gate.open();
    await m.until(() => m.spends(SMALL), 'verdict at 3 sat/vB');
    expect(m.cta().disabled).toBe(false);
    // The label carries the price at the new rate.
    const total = m.component.bidCost()!.totalSats;
    expect(m.cta().textContent?.trim()).toBe(`Place bid for ${formatSatAmount(total)}`);
    // SEAM TEST, load-bearing: the bid's ledger rows carry the SDK's labels
    // (price, the cat's coin the buyer receives with the cat, fee, change).
    expect(m.component.bidCost()?.rows.map((r) => r.label)).toEqual(
      [LEDGER_LABELS.price, LEDGER_LABELS.catSatsWithCat, LEDGER_LABELS.networkFee, LEDGER_LABELS.change]);
  });

  // The SDK's guard refuses a create-bid click while a dropped pin is still
  // set, rather than silently spend the fallback. The page releases the pin and
  // keeps the refusal readable. Mutation: drop `setSelectedFundingUtxo(null)`
  // and the pin stays, so the release assertion goes red.
  it('FSCE: clicking the bid button on a dropped pin is refused; the handler releases the pin and names the dropped coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    await m.typeRate(50); // SMALL no longer covers -> the pin is dropped
    await m.until(() => m.spends(LARGE), 'resolves to the large coin');
    expect(m.orch.getSnapshot().selectedFundingUtxo?.txid).toBe(SMALL.txid);

    await m.component.onCreateBidClick(); // the SDK refuses (FSCE), nothing signed
    expect(m.orch.getSnapshot().selectedFundingUtxo).toBeNull(); // pin released at once
    expect(m.component.fundingReconfirm()?.outpoint).toEqual({ txid: SMALL.txid, vout: 0 });
    expect(m.component.fundingReconfirm()?.after).toContain('Confirm a funding UTXO again');

    await m.until(() => m.q('place-bid-funding-reconfirm') !== null, 'reconfirm banner shown');
    // The sentence names the dropped coin shortened, as a link that carries the full outpoint.
    expect(text(m.q('place-bid-funding-reconfirm'))).toContain(`The selected funding UTXO ${shortId(SMALL.txid)}:0 `);
    const coin = m.q('place-bid-funding-reconfirm')?.querySelector('a');
    expect(coin?.title).toBe(`${SMALL.txid}:0`);
    expect(coin?.getAttribute('href')).toBe(`https://ordpool.space/tx/${SMALL.txid}`);
    await m.until(() => m.spends(LARGE), 'resolves to the large coin after release');
  });
});
