/**
 * @test-kind unit
 * Real:   Transfer component with its real template and children (FeesPicker, UtxoPicker,
 *         DroppedSelectionNotice, FundingAssetList, WalletConnect); the SDK Cat21TransferOrchestrator on the
 *         production port wiring (cat21OrchestratorPorts, 'derive'), the SDK Cat21Service and UtxoContentScanner,
 *         recommendFunding and describeFundingPick; CatUtxoLookupService, OrdApiService
 * Faked:  fetch (testing/funding-fetch.fixtures): electrs' UTXO list (fundingCoin rows built on
 *         electrsConfirmedUtxoFixture, ordpool-sdk/testing), the fee tiers (preciseFeesFixture, ordpool-sdk)
 *         and ord + cat21-ord /output (cleanOutputFixture, inscribedOutputFixture, ordpool-sdk)
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         HttpClient -> HttpTestingController: cat21-ord /address for the holdings list answers no cats (the
 *         OrdAddressResponse shape ord-api.service.spec pins)
 *         The cat to send is set on the real orchestrator (setCatUtxo), as the page does after a pick
 * Proves: a picked coin that no longer covers at a raised fee rate, or that leaves the wallet, is named in a
 *         notice with its reason and remedy, the summary's funding row and the picker's ✓ show the coin the SDK spends
 *         instead, and the CTA follows the SDK's verdict on that coin (enabled on a clean replacement, disabled
 *         when nothing replaces it, and while a recompute is in flight); a new pick clears the notice; with no pick a
 *         rate change shows none
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { Cat21Service, Cat21TransferOrchestrator, Network, TxnOutput, UtxoContentScanner, WalletInfo, WalletService, parseCatId, outpointKey, formatSats } from 'ordpool-sdk';

import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';
import { cat21OrchestratorPorts } from '../../shared/cat21-orchestrator-ports';
import { environment } from '../../../environments/environment';
import { Transfer } from './transfer';
import { FUNDING_TEST_CONFIG, FUNDING_TEST_SERVICE_CONFIG, FundingFetch, installFundingFetch } from '../../testing/funding-fetch.fixtures';
import { memoryHistory, oneCatUtxo, quietOpenSends } from '../../testing/orchestrator-ports.fixtures';
import { WalletServiceStub } from '../../testing/wallet.fixtures';
import {
  TEST_ORDINALS_ADDRESS,
  TEST_PAYMENT_ADDRESS,
  fundingCoin,
  oneAddressTestWallet,
  testWallet,
} from '../../testing/test-wallet.fixtures';
import { shortId } from '../../testing/short-id';
import { catOutputFixture, cleanOutputFixture, inscribedOutputFixture } from 'ordpool-sdk/testing';

const INSCRIPTION_ID = `${'e'.repeat(64)}i0`;
/** Covers the transfer fee at the seeded 2 sat/vB, not at 50. */
const SMALL = fundingCoin(2_000, 0xa1);
/** Covers the transfer fee at every rate these cases set. */
const LARGE = fundingCoin(200_000, 0xa2);
/** The cat being sent: an outpoint the funding list does not contain. */
const CAT = { catNumber: 7, catId: parseCatId('a'.repeat(64)), txid: 'c7'.repeat(32), vout: 0, value: 546 };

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
  const orch = new Cat21TransferOrchestrator({
    ...cat21OrchestratorPorts(cat21, FUNDING_TEST_CONFIG, Network.Mainnet, 'derive'),
    history: memoryHistory(),
    openSends: quietOpenSends(),
    scan: { classify: async (outpoint: string) => { await gate.held; return scanner.classify(outpoint); } },
    // The cat UTXO holds its cat alone; this spec is about funding, not the cat UTXO check.
    catUtxoContent: { inspectCatUtxo: async (outpoint: string) => oneCatUtxo(outpoint, CAT.catNumber) },
  });
  const wallets = new WalletServiceStub();

  await TestBed.configureTestingModule({
    imports: [Transfer],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: cat21Config, useValue: FUNDING_TEST_CONFIG },
      { provide: bitcoinNetwork, useValue: Network.Mainnet },
      { provide: Cat21Service, useValue: cat21 },
      { provide: UtxoContentScanner, useValue: scanner },
      { provide: WalletService, useValue: wallets },
      { provide: Cat21TransferOrchestrator, useValue: orch },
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
  const cta = () => el.querySelector('button[data-testid="transfer-cta"]') as HTMLButtonElement;
  const spends = (c: TxnOutput) => component.resolvedFundingUtxo()?.txid === c.txid && component.resolvedFundingStatus() === 'ready';
  /** The outpoint the summary's Funding UTXO row shows. */
  const summarySource = () => text(q('cost-paid-from'));
  /** The txid of the picker row marked ✓. */
  const checkedRow = () => (openList(), el).querySelector('.utxo-row-selected')?.getAttribute('data-testid') ?? null;

  /** Connect `w`, answer its holdings, set the cat and a recipient, and wait for the SDK to settle on a coin. */
  async function connect(w: WalletInfo, first: TxnOutput): Promise<void> {
    wallets.connectedWalletSubject.next(w);
    fixture.detectChanges();
    http
      .expectOne(`${environment.ordExplorer}/address/${w.ordinalsAddress}`)
      .flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    orch.setCatUtxo(CAT);
    component.onRecipientChange(TEST_ORDINALS_ADDRESS);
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

  return { fixture, component, el, orch, wallets, http, until, connect, pick, enterRate, typeRate, holdScans, gate, q, cta, spends, summarySource, checkedRow, openList };
}

describe('Transfer: a replaced pick is named (droppedSelection)', () => {

  it('the size beside the cost is the SDK vsize of the spent coin and follows a coin change', async () => {
    // At 10 sat/vB the small coin folds its change into the fee (one output
    // less), so the two coins simulate to different sizes.
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.typeRate(10);
    await m.pick(SMALL);
    await m.until(() => m.spends(SMALL), 'spends the small coin');
    const sizeOf = (c: TxnOutput) => m.component.feeByOutpoint().get(outpointKey(c))?.vsize;
    const small = sizeOf(SMALL);
    const large = sizeOf(LARGE);
    expect(typeof small).toBe('number');
    expect(typeof large).toBe('number');
    expect(small).not.toBe(large);
    await m.until(() => text(m.q('cost-vsize')) === `${small} vB`, 'size of the small coin');

    await m.pick(LARGE);
    await m.until(() => m.spends(LARGE), 'spends the large coin');
    await m.until(() => text(m.q('cost-vsize')) === `${large} vB`, 'size of the large coin');
    // The size and its unit never part at a line end (HQ FORM-CONCEPT b23bc2b).
    expect(m.q('cost-vsize')?.textContent).toContain(`${large}\u00a0vB`);
    expect(io!.unexpected).toEqual([]);
  });

  it('below-requirement: the picked coin no longer covers at 50 sat/vB; the notice names it, the transfer spends the other coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    expect(m.q('transfer-dropped-selection')).toBeNull();

    await m.typeRate(50);
    await m.until(() => m.spends(LARGE), 'spends the large coin');

    const notice = m.q('transfer-dropped-selection');
    expect(notice?.getAttribute('data-reason')).toBe('below-requirement');
    expect(text(notice)).toBe(
      'The coin you picked no longer covers this action at this fee rate, so it was replaced.',
    );
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
    expect(m.checkedRow()).toBe(`utxo-row-${LARGE.txid}-0`);
    expect(m.cta().disabled).toBe(false);
    expect(m.el.querySelector('[data-testid="transfer-coin-list"] [data-testid="transfer-funding-picker"]')).not.toBeNull();
    expect(io!.unexpected).toEqual([]);
  });

  it('gone: the picked coin leaves the wallet; the notice names it, the transfer spends the other coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(LARGE);

    io!.setUtxos(TEST_PAYMENT_ADDRESS, [SMALL]);
    await m.orch.refreshUtxos();
    await m.until(() => m.spends(SMALL), 'spends the small coin');

    const notice = m.q('transfer-dropped-selection');
    expect(notice?.getAttribute('data-reason')).toBe('gone');
    expect(text(notice)).toBe('The coin you picked is no longer in the wallet, so it was replaced.');
    expect(m.summarySource()).toBe(`${shortId(SMALL.txid)}:0`);
    expect(m.checkedRow()).toBe(`utxo-row-${SMALL.txid}-0`);
    expect(m.cta().disabled).toBe(false);
  });

  it('gone with nothing to replace it: the notice stays, no coin is spent and the CTA is disabled', async () => {
    // One-address wallet: the remaining coin carries an inscription, which the
    // SDK will not spend on its own, so the drop resolves to no coin at all.
    const dirty = fundingCoin(150_000, 0xa3);
    const m = await mount([LARGE, dirty]);
    io!.setOutput(outpointKey(dirty), inscribedOutputFixture(INSCRIPTION_ID));
    await m.connect(oneAddressTestWallet(), LARGE);
    await m.pick(LARGE);

    io!.setUtxos(TEST_PAYMENT_ADDRESS, [dirty]);
    await m.orch.refreshUtxos();
    await m.until(() => m.component.resolvedFundingStatus() === 'expert-required', 'expert-required');

    expect(m.q('transfer-dropped-selection')?.getAttribute('data-reason')).toBe('gone');
    expect(m.component.resolvedFundingUtxo()).toBeNull();
    expect(m.q('cost-paid-from')).toBeNull();
    expect(m.cta().disabled).toBe(true);
  });

  it('a new pick clears the notice', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    await m.typeRate(50);
    await m.until(() => m.q('transfer-dropped-selection') !== null, 'notice shown');

    await m.pick(LARGE);

    expect(m.q('transfer-dropped-selection')).toBeNull();
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
  });

  it('with no pick, a rate change that moves the SDK to another coin shows no notice', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);

    await m.typeRate(50);
    await m.until(() => m.spends(LARGE), 'spends the large coin');

    expect(m.component.droppedSelection()).toBeNull();
    expect(m.q('transfer-dropped-selection')).toBeNull();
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
    expect(m.component.canTransfer()).toBe(false);
    m.fixture.detectChanges();
    expect(m.cta().disabled).toBe(true);
    expect(m.cta().textContent?.trim()).toBe('Checking…');

    m.gate.open();
    await m.until(() => m.spends(SMALL), 'verdict at 3 sat/vB');
    expect(m.cta().disabled).toBe(false);
    // The label carries the price at the new rate.
    const total = m.component.transferCost()!.totalSats;
    expect(m.cta().textContent?.replace(/\s+/g, ' ').trim()).toBe(`Send cat for ${formatSats(total)} sats`);
  });

  // The SDK's guard refuses a transfer click while a dropped pin is still set,
  // rather than silently spend the fallback. The page releases the pin and keeps
  // the refusal readable. Mutation: drop `setSelectedFundingUtxo(null)` and the
  // pin stays, so the release assertion goes red.
  it('FSCE: clicking Transfer on a dropped pin is refused; the handler releases the pin and names the dropped coin', async () => {
    const m = await mount([SMALL, LARGE]);
    await m.connect(testWallet(), SMALL);
    await m.pick(SMALL);
    await m.typeRate(50); // SMALL no longer covers -> the pin is dropped
    await m.until(() => m.spends(LARGE), 'resolves to the large coin');
    expect(m.orch.getSnapshot().selectedFundingUtxo?.txid).toBe(SMALL.txid);

    await m.component.onTransferClick(); // the SDK refuses (FSCE), nothing signed
    expect(m.orch.getSnapshot().selectedFundingUtxo).toBeNull(); // pin released at once
    expect(m.component.fundingReconfirm()?.outpoint).toEqual({ txid: SMALL.txid, vout: 0 });
    expect(m.component.fundingReconfirm()?.after).toContain('Confirm a funding UTXO again');

    await m.until(() => m.q('transfer-funding-reconfirm') !== null, 'reconfirm banner shown');
    // The sentence names the dropped coin shortened, as a link that carries the full outpoint.
    expect(text(m.q('transfer-funding-reconfirm'))).toContain(`The selected funding UTXO ${shortId(SMALL.txid)}:0 `);
    const coin = m.q('transfer-funding-reconfirm')?.querySelector('a');
    expect(coin?.title).toBe(`${SMALL.txid}:0`);
    expect(coin?.getAttribute('href')).toBe(`https://ordpool.space/tx/${SMALL.txid}`);
    await m.until(() => m.spends(LARGE), 'resolves to the large coin after release');
  });
});

/**
 * SEAM TEST, load-bearing (HQ "A library's CI cannot find an integration defect,
 * only a consumer can"): the SDK excludes the coin an action already spends from
 * its funding candidates (`withoutActionInputs`, SDK 88fec0d); this pins that the
 * page, on its production port wiring, never offers the cat being sent as the coin
 * that pays the fee. A one-address wallet lists the cat among its spendable coins,
 * and spending it as funding builds a transaction with the same outpoint twice.
 */
describe('Transfer: the cat being sent never pays its own fee (one-address wallet)', () => {
  /** The cat being sent, as the wallet's UTXO list shows it: the same outpoint as CAT. */
  const CAT_COIN = { ...fundingCoin(CAT.value, 0xc7), txid: CAT.txid };
  const catCovers = (m: Awaited<ReturnType<typeof mount>>) =>
    m.component.fundingRecommendation().candidates.some((c) => outpointKey(c) === outpointKey(CAT_COIN));

  async function mountWithCat(coins: TxnOutput[]) {
    expect(outpointKey(CAT_COIN)).toBe(`${CAT.txid}:${CAT.vout}`);
    const m = await mount(coins);
    io!.setOutput(outpointKey(CAT_COIN), catOutputFixture(parseCatId(CAT.txid), CAT.catNumber));
    return m;
  }

  it('beside a clean coin: the cat is no candidate and has no row, the clean coin pays', async () => {
    const m = await mountWithCat([CAT_COIN, LARGE]);
    await m.connect(oneAddressTestWallet(), LARGE);

    expect(catCovers(m)).toBe(false);
    m.openList();
    expect(m.el.querySelector(`[data-testid="utxo-row-${CAT.txid}-0"]`)).toBeNull();
    expect(m.el.querySelector(`[data-testid="utxo-row-${LARGE.txid}-0"]`)).not.toBeNull();
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
  });

  it('alone: nothing pays the fee, no coin is spent and the CTA is disabled', async () => {
    const m = await mountWithCat([CAT_COIN]);
    m.wallets.connectedWalletSubject.next(oneAddressTestWallet());
    m.fixture.detectChanges();
    m.http
      .expectOne(`${environment.ordExplorer}/address/${TEST_PAYMENT_ADDRESS}`)
      .flush({ outputs: [], cats: [], cat_numbers: [], sat_balance: 0 });
    m.orch.setCatUtxo(CAT);
    m.component.onRecipientChange(TEST_ORDINALS_ADDRESS);
    // The empty recommendation before any simulation also reads 'insufficient';
    // the verdict counts only once the SDK has simulated this transfer, which is
    // when it fills `catUtxoContent` (`simulation` stays null without a plan).
    await m.until(
      () => m.orch.getSnapshot().catUtxoContent !== null && m.component.fundingRecommendation().status === 'insufficient',
      'insufficient after a simulation',
    );

    expect(catCovers(m)).toBe(false);
    expect(m.component.resolvedFundingUtxo()).toBeNull();
    expect(m.q('cost-paid-from')).toBeNull();
    expect(m.cta().disabled).toBe(true);
  });

  it('an explicit pick of the cat is dropped and named; the clean coin pays', async () => {
    const m = await mountWithCat([CAT_COIN, LARGE]);
    await m.connect(oneAddressTestWallet(), LARGE);

    m.orch.setSelectedFundingUtxo(CAT_COIN);
    await m.until(() => m.component.droppedSelection() !== null && m.spends(LARGE), 'pick of the cat dropped');

    expect(m.component.droppedSelection()).toEqual({ txid: CAT.txid, vout: 0, reason: 'gone' });
    expect(m.q('transfer-dropped-selection')).not.toBeNull();
    expect(m.component.resolvedFundingUtxo()?.txid).toBe(LARGE.txid);
    expect(m.summarySource()).toBe(`${shortId(LARGE.txid)}:0`);
  });
});
