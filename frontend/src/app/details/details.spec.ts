/**
 * @test-kind unit
 * Real:   Details component
 * Faked:  WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         ApiService, OrdApiService, CatUtxoLookupService, Cat21AskService, Cat21BidsService -> jest.fn() stubs (hand-written; sibling modules)
 *         UtxoContentScanner -> `inspectCatUtxo` stub answering CatUtxoContent in the shape `inspectCatUtxoViaOrd` returns (oneCatUtxo)
 * Proves: the sell permalink, buy query params, button states, ask parsing, outpoint intent-lock and the orderbook publish flow,
 *         which reads the cat coin with the SDK's accept rule and never publishes a refused coin
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { provideRouter } from '@angular/router';
import { EMPTY, Observable, Subject, of, throwError } from 'rxjs';

import { BidTargetCat, CatUtxoContent, formatSatAmount, KnownOrdinalWalletType, normalizeInscriptionId, parseCatId, REQUEST_LEFT_OPEN, UtxoContentScanner, WALLET_LEFT_UNPUBLISHED, WALLET_NOT_CONNECTED, WalletNotConnectedError, WalletInfo, WalletService, keepNumbersOnOneLine } from 'ordpool-sdk';

import { Details } from './details';
import { ApiService } from '../shared/cat21-api';
import { Cat21BidsService, PersistedCat21Bid } from '../shared/cat21-bids.service';
import { Cat21AskService } from '../shared/cat21-ask.service';
import { PriceService } from '../shared/price.service';
import { cat21Config } from '../shared/sdk-tokens';
import { CatUtxoLookupService } from '../shared/cat-utxo-lookup.service';
import { OrdApiService } from '../shared/ord-api.service';
import { OpenPublish } from '../shared/wallet-waiting-notice/open-publish';
import { ASKED_TEXT, expectWaitingBefore, silentWallet } from '../testing/silent-wallet';
import { oneCatUtxo } from '../testing/orchestrator-ports.fixtures';
import { inscriptionIds, openCounts } from '../testing/counted-assets';
import { makeWallet, WalletServiceStub } from '../testing/wallet.fixtures';

// ---------------------------------------------------------------------------
// Split payment vs ordinals addresses ARE THE POINT of this spec. We're
// pinning the sell modal's ORIGIN of the payTo permalink parameter,
// wallet.paymentAddress, never wallet.ordinalsAddress and never the ord
// owner lookup. This is the source-side guarantee to the
// place-bid/accept-bid fixes.
// ---------------------------------------------------------------------------
const WALLET_PAYMENT = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8zeqchgx';
const WALLET_ORDINALS = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9';

const wallet = makeWallet;

/** The mint txid every stub cat carries; the target lookup starts from it. */
const MINT_TXID = 'cd'.repeat(32);

class ApiServiceStub {
  catsControllerGetCatByNumber = jest.fn((n: number) => of({ catNumber: n, txHash: MINT_TXID, value: 546, fee: 7600, feeRate: 50.1, mintedAt: '2024-01-04T10:00:00.000Z' } as unknown));
  catsControllerGetStatus = jest.fn(() => of({ lastSyncedCatNumber: 100_000 } as unknown));
}

class OrdApiServiceStub {
  private ownerImpl: (n: number) => Observable<string | null> = () => EMPTY;
  private catsAtOutputImpl: (txid: string, vout: number) => Observable<number[] | null> = () => of([]);
  setOwner(fn: (n: number) => Observable<string | null>) {
    this.ownerImpl = fn;
  }
  setCatsAtOutput(fn: (txid: string, vout: number) => Observable<number[] | null>) {
    this.catsAtOutputImpl = fn;
  }
  getCurrentOwner = (n: number) => this.ownerImpl(n);
  getCatsAtOutput = (txid: string, vout: number) => this.catsAtOutputImpl(txid, vout);
}

class BidsServiceStub {
  private bidsImpl: (txid: string, vout: number) => Observable<PersistedCat21Bid[]> = () => of([]);
  setBids(fn: (txid: string, vout: number) => Observable<PersistedCat21Bid[]>) {
    this.bidsImpl = fn;
  }
  getBidsForOutpoint = (txid: string, vout: number) => this.bidsImpl(txid, vout);
  deleteBid = jest.fn();
}

// Minimal target shape, details.ts only reads txid + vout off `.target`.
const targetAt = (txid: string, vout: number): { target: BidTargetCat; sellerAddress: string } => ({
  target: { catNumber: 42, txid, vout, value: 546, scriptPubKey: new Uint8Array([0x51, 0x20]) },
  sellerAddress: 'bc1p-someone',
});

class LookupStub {
  private targetImpl: (n: number) => Observable<{ target: BidTargetCat; sellerAddress: string } | null> = () => EMPTY;
  setTarget(fn: (n: number) => Observable<{ target: BidTargetCat; sellerAddress: string } | null>) {
    this.targetImpl = fn;
  }
  getTargetByNumber = (n: number) => this.targetImpl(n);
  readonly getTargetByMintTx = jest.fn((n: number, _txHash: string) => this.targetImpl(n));
  getMyHoldings = jest.fn();
}

/** Lets a timer turn pass, so the async coin read and its follow-ups settle. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The cat UTXO read the page asks the scanner for; one cat and nothing else unless a test says otherwise. */
class ScannerStub {
  readonly inspectCatUtxo = jest.fn(async (outpoint: string): Promise<CatUtxoContent> => oneCatUtxo(outpoint, 42));
}

class AskServiceStub {
  publishAsk = jest.fn();
  getAskForCat = jest.fn((_: number) => of(null as unknown));
}

/** An active ask of cat #42, paid to `payTo`. */
const orderbookAsk = (payTo: string) => ({
  id: 'x', catNumber: 42, cats: [42], network: 'mainnet', askSats: 21_000, payTo,
  catTxid: 'a'.repeat(64), catVout: 0, ordinalsAddress: 'bc1p-someone-else', signedAt: 1_784_400_000, signature: '', createdAt: '2026-07-19T10:00:00.000Z',
});

async function setup(opts: {
  catNumber?: number;
  payTo?: string;
  ask?: string;
  catTxid?: string;
  catVout?: string;
  owner?: (n: number) => Observable<string | null>;
  currentTarget?: (n: number) => Observable<{ target: BidTargetCat; sellerAddress: string } | null>;
  bids?: (txid: string, vout: number) => Observable<PersistedCat21Bid[]>;
  catsAtOutput?: (txid: string, vout: number) => Observable<number[] | null>;
  /** Render the real template (the page's heading outline) instead of none. */
  realTemplate?: boolean;
  /** What `GET /api/cat/:n` answers. */
  cat?: unknown;
  /** What the scanner reads on the cat coin. */
  catCoin?: (outpoint: string) => Promise<CatUtxoContent>;
  /** The BTC/USD rate PriceService answers; null (no rate) unless a test sets one. */
  btcUsd?: number | null;
  /** What `getAskForCat` answers (the active orderbook ask). */
  activeAsk?: unknown;
} = {}) {
  const walletService = new WalletServiceStub();
  const api = new ApiServiceStub();
  const ordApi = new OrdApiServiceStub();
  const lookup = new LookupStub();
  const askService = new AskServiceStub();
  const bidsService = new BidsServiceStub();
  const scanner = new ScannerStub();
  if (opts.catCoin) scanner.inspectCatUtxo.mockImplementation(opts.catCoin);
  if (opts.owner) ordApi.setOwner(opts.owner);
  if (opts.currentTarget) lookup.setTarget(opts.currentTarget);
  if (opts.bids) bidsService.setBids(opts.bids);
  if (opts.catsAtOutput) ordApi.setCatsAtOutput(opts.catsAtOutput);
  if (opts.cat !== undefined) api.catsControllerGetCatByNumber.mockReturnValue(of(opts.cat));
  if (opts.activeAsk !== undefined) askService.getAskForCat.mockReturnValue(of(opts.activeAsk));

  TestBed.configureTestingModule({
    imports: [Details],
    providers: [
      provideHttpClient(),
      provideRouter([]),
      { provide: WalletService, useValue: walletService },
      { provide: ApiService, useValue: api },
      { provide: OrdApiService, useValue: ordApi },
      { provide: CatUtxoLookupService, useValue: lookup },
      { provide: Cat21AskService, useValue: askService },
      { provide: Cat21BidsService, useValue: bidsService },
      { provide: UtxoContentScanner, useValue: scanner },
      // The BTC/USD rate is IO (GET <mempool>/api/v1/prices); no spec reaches the network.
      { provide: PriceService, useValue: { getBtcUsd: () => of(opts.btcUsd ?? null) } },
      // The Connect button in the action row (no wallet) injects the SDK config;
      // nothing here connects, so no URL is ever called.
      { provide: cat21Config, useValue: { mempoolApiUrl: 'http://test-mempool', ordApiUrl: 't', cat21OrdApiUrl: 't' } },
    ],
  });
  if (!opts.realTemplate) TestBed.overrideComponent(Details, { set: { template: '', imports: [] } });
  await TestBed.compileComponents();

  const fixture = TestBed.createComponent(Details);
  fixture.componentRef.setInput('catNumber', opts.catNumber ?? 42);
  if (opts.payTo !== undefined) fixture.componentRef.setInput('payTo', opts.payTo);
  if (opts.ask !== undefined) fixture.componentRef.setInput('ask', opts.ask);
  if (opts.catTxid !== undefined) fixture.componentRef.setInput('catTxid', opts.catTxid);
  if (opts.catVout !== undefined) fixture.componentRef.setInput('catVout', opts.catVout);
  fixture.detectChanges();
  // The target lookup starts from the loaded cat's txHash, so let the cat
  // resource resolve and the effects that start the lookup run.
  await fixture.whenStable();
  fixture.detectChanges();

  return { fixture, component: fixture.componentInstance, walletService, ordApi, api, lookup, askService, bidsService, scanner };
}

describe('Details: sell permalink (`generatedPermalink`)', () => {

  it('null when askInput is empty', async () => {
    const { component } = await setup();
    expect(component.generatedPermalink()).toBeNull();
  });

  it('null when askInput is not a positive integer', async () => {
    const { component } = await setup();
    component.onAskInputChange('not-a-number');
    expect(component.generatedPermalink()).toBeNull();
    component.onAskInputChange('0');
    expect(component.generatedPermalink()).toBeNull();
    component.onAskInputChange('-1');
    expect(component.generatedPermalink()).toBeNull();
  });

  it.each(['21,000', '21.000', '1e6', '21000abc'])('"%s" is no asking price: no link, no listing, and the reason', async (typed) => {
    const { component } = await setup();
    component.onAskInputChange(typed);
    expect([component.askSatsInput(), component.generatedPermalink(), component.canList()]).toEqual([null, null, false]);
    expect(component.askError()).toBe('Enter whole sats without a comma or a point, for example 21\u00a0000.');
  });

  it('an asking price with grouping spaces is read whole', async () => {
    const { component } = await setup();
    component.onAskInputChange('21\u00a0000');
    expect(component.askSatsInput()).toBe(21_000);
    expect(component.generatedPermalink()).toContain('ask=21000');
  });

  it('with a wallet connected, includes payTo=wallet.paymentAddress (the fix) AND ask=<n>', async () => {
    const { component, walletService } = await setup();
    walletService.connectedWalletSubject.next(wallet());
    component.onAskInputChange('21000');

    const url = component.generatedPermalink();
    expect(url).not.toBeNull();
    const parsed = new URL(url!);
    expect(parsed.pathname).toBe('/cat/42');
    expect(parsed.searchParams.get('ask')).toBe('21000');
    // CRITICAL: payTo is the wallet's PAYMENT address, not the ordinals one.
    expect(parsed.searchParams.get('payTo')).toBe(WALLET_PAYMENT);
    // Explicit anti-regression: the ordinals address must never appear.
    expect(url).not.toContain(WALLET_ORDINALS);
  });

  it('without a wallet, falls back to ask-only (no payTo) so buyer prompts seller instead of silent misroute', async () => {
    const { component } = await setup();
    component.onAskInputChange('21000');
    const url = component.generatedPermalink();
    expect(url).not.toBeNull();
    const parsed = new URL(url!);
    expect(parsed.searchParams.get('ask')).toBe('21000');
    expect(parsed.searchParams.get('payTo')).toBeNull();
  });

  it('wallet swap updates payTo in the generated link', async () => {
    const OLD_PAY = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8zeqchgx';
    const NEW_PAY = 'bc1qgc0m7cd9s3z9wmpc9djcygxzr9s5s9rlaqlfr9';
    const { component, walletService } = await setup();
    walletService.connectedWalletSubject.next(wallet({ paymentAddress: OLD_PAY }));
    component.onAskInputChange('21000');
    expect(new URL(component.generatedPermalink()!).searchParams.get('payTo')).toBe(OLD_PAY);
    walletService.connectedWalletSubject.next(wallet({ paymentAddress: NEW_PAY }));
    expect(new URL(component.generatedPermalink()!).searchParams.get('payTo')).toBe(NEW_PAY);
  });
});

describe('Details: the coin of the cat in the address', () => {
  it('the next cat\'s link names no coin until that cat\'s own is known', async () => {
    const next = new Subject<{ target: BidTargetCat; sellerAddress: string }>();
    const { fixture, component } = await setup({ currentTarget: (n) => (n === 42 ? of(targetAt('a'.repeat(64), 0)) : next) });
    const coin = () => new URL(component.generatedPermalink() ?? '').searchParams.get('catTxid');
    component.onAskInputChange('21000');
    expect(coin()).toBe('a'.repeat(64));

    fixture.componentRef.setInput('catNumber', 43);
    component.onAskInputChange('21000');
    expect(coin()).toBeNull();
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    component.onAskInputChange('21000');
    expect(coin()).toBeNull();

    const own = targetAt('b'.repeat(64), 1);
    next.next({ ...own, target: { ...own.target, catNumber: 43 } });
    await settle();
    fixture.detectChanges();
    expect(coin()).toBe('b'.repeat(64));
  });
});

describe('Details: buyQueryParams (forward payTo from URL to place-bid)', () => {

  it('URL carries payTo → buyQueryParams forwards sellerPaymentAddress', async () => {
    const { component } = await setup({ catNumber: 7, ask: '21000', payTo: WALLET_PAYMENT });
    const params = component.buyQueryParams() ?? {};
    expect(params['catNumber']).toBe('7');
    expect(params['askPrice']).toBe('21000');
    expect(params['payTo']).toBe(WALLET_PAYMENT);
  });

  it('URL lacks payTo → buyQueryParams omits it (legacy links still work; buyer types it)', async () => {
    const { component } = await setup({ catNumber: 7, ask: '21000' });
    const params = component.buyQueryParams() ?? {};
    expect(params['catNumber']).toBe('7');
    expect(params['askPrice']).toBe('21000');
    expect(params['payTo']).toBeUndefined();
  });

  it('URL lacks ask → buyQueryParams omits askPrice too', async () => {
    const { component } = await setup({ catNumber: 7 });
    const params = component.buyQueryParams() ?? {};
    expect(params['catNumber']).toBe('7');
    expect(params['askPrice']).toBeUndefined();
    expect(params['payTo']).toBeUndefined();
  });
});

describe('Details: a Buy link needs a payment address that reads as one', () => {
  it.each([
    ['a link with one', WALLET_PAYMENT, true],
    ['a link with another text', 'x', false],
  ])('%s', async (_what, payTo, shown) => {
    const { fixture } = await setup({ realTemplate: true, ask: '21000', payTo, owner: () => of('bc1p-someone-else'), activeAsk: orderbookAsk(payTo) });
    (TestBed.inject(WalletService) as unknown as WalletServiceStub).connectedWalletSubject.next(wallet());
    await settle();
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('[data-testid="cat-active-ask-price"]')?.textContent).toContain('Listed for');
    expect(el.querySelector('[data-testid="cat-active-ask-buy"]') !== null).toBe(shown);
    expect(el.querySelector('[data-testid="cat-action-buy"]') !== null).toBe(shown);
  });
});

describe('Details: button state computeds', () => {

  it('all three buttons downgrade to "connect" when no wallet + owner resolved', async () => {
    const { fixture, component } = await setup({
      owner: () => of('bc1p-someone-else'),
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    fixture.detectChanges();
    expect(component.sellButtonState()).toBe('connect');
    expect(component.buyButtonState()).toBe('connect');
    expect(component.sendButtonState()).toBe('connect');
  });

  it('owner === wallet.ordinalsAddress → sell/send enabled, buy owns-it', async () => {
    const { fixture, component, walletService } = await setup({
      owner: () => of(WALLET_ORDINALS),
    });
    walletService.connectedWalletSubject.next(wallet());
    fixture.detectChanges();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    fixture.detectChanges();
    expect(component.sellButtonState()).toBe('enabled');
    expect(component.sendButtonState()).toBe('enabled');
    expect(component.buyButtonState()).toBe('owns-it');
  });

  it('owner !== wallet.ordinalsAddress → sell/send not-owner, buy enabled', async () => {
    const { fixture, component, walletService } = await setup({
      owner: () => of('bc1p-someone-else'),
    });
    walletService.connectedWalletSubject.next(wallet());
    fixture.detectChanges();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    fixture.detectChanges();
    expect(component.sellButtonState()).toBe('not-owner');
    expect(component.sendButtonState()).toBe('not-owner');
    expect(component.buyButtonState()).toBe('enabled');
  });

  it('owner = null (free / unspendable) → all three buttons are "free"', async () => {
    const { fixture, component, walletService } = await setup({
      owner: () => of(null),
    });
    walletService.connectedWalletSubject.next(wallet());
    fixture.detectChanges();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    fixture.detectChanges();
    expect(component.sellButtonState()).toBe('free');
    expect(component.buyButtonState()).toBe('free');
    expect(component.sendButtonState()).toBe('free');
    expect(component.isFree()).toBe(true);
  });

  it('ord lookup errors → all three buttons are "unknown" (never guess)', async () => {
    const { fixture, component, walletService } = await setup({
      owner: () => throwError(() => new Error('ord down')),
    });
    walletService.connectedWalletSubject.next(wallet());
    fixture.detectChanges();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    fixture.detectChanges();
    expect(component.sellButtonState()).toBe('unknown');
    expect(component.buyButtonState()).toBe('unknown');
    expect(component.sendButtonState()).toBe('unknown');
    expect(component.ownerLookupUnknown()).toBe(true);
  });
});

describe('Details: askSats parsing', () => {
  it('unspecified → null', async () => {
    const { component } = await setup();
    expect(component.askSats()).toBeNull();
  });

  it('positive integer → number', async () => {
    const { component } = await setup({ ask: '21000' });
    expect(component.askSats()).toBe(21_000);
  });

  it('zero → null', async () => {
    const { component } = await setup({ ask: '0' });
    expect(component.askSats()).toBeNull();
  });

  it('garbage → null', async () => {
    const { component } = await setup({ ask: 'nope' });
    expect(component.askSats()).toBeNull();
  });
});

describe('Details: catOutpoint intent-lock (stale detection)', () => {

  const CURRENT_TXID = 'aa'.repeat(32); // matches the URL-supplied catTxid
  const OTHER_TXID = 'bb'.repeat(32); // different outpoint → stale

  it('generatedPermalink includes catTxid + catVout from the CURRENT lookup at modal-open time', async () => {
    const { component, walletService } = await setup({
      currentTarget: () => of(targetAt(CURRENT_TXID, 0)),
    });
    walletService.connectedWalletSubject.next(wallet());
    // Give the resource one tick.
    for (let i = 0; i < 5; i++) await Promise.resolve();

    component.onAskInputChange('21000');
    const url = component.generatedPermalink();
    expect(url).not.toBeNull();
    const parsed = new URL(url!);
    expect(parsed.searchParams.get('catTxid')).toBe(CURRENT_TXID);
    expect(parsed.searchParams.get('catVout')).toBe('0');
    // The intent-lock IS the whole point, anti-regression that the
    // permalink still carries payTo alongside.
    expect(parsed.searchParams.get('payTo')).toBe(WALLET_PAYMENT);
  });

  it('generatedPermalink OMITS catTxid when the current-target lookup has not resolved', async () => {
    const { component, walletService } = await setup({
      currentTarget: () => EMPTY, // never emits
    });
    walletService.connectedWalletSubject.next(wallet());
    component.onAskInputChange('21000');
    const url = component.generatedPermalink();
    expect(url).not.toBeNull();
    expect(new URL(url!).searchParams.get('catTxid')).toBeNull();
  });

  it('URL-supplied catTxid parses via linkedOutpoint()', async () => {
    const { component } = await setup({ catTxid: CURRENT_TXID, catVout: '0' });
    expect(component.linkedOutpoint()).toEqual({ txid: CURRENT_TXID, vout: 0 });
  });

  it('URL missing catVout → linkedOutpoint is null (partial intent-lock is not an intent-lock)', async () => {
    const { component } = await setup({ catTxid: CURRENT_TXID });
    expect(component.linkedOutpoint()).toBeNull();
  });

  it('garbage catTxid → linkedOutpoint is null', async () => {
    const { component } = await setup({ catTxid: 'not-hex', catVout: '0' });
    expect(component.linkedOutpoint()).toBeNull();
  });

  it('isStaleBid is TRUE when URL outpoint ≠ current outpoint (cat moved)', async () => {
    const { component } = await setup({
      catTxid: CURRENT_TXID,
      catVout: '0',
      currentTarget: () => of(targetAt(OTHER_TXID, 0)),
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(component.isStaleBid()).toBe(true);
  });

  it('isStaleBid is FALSE when URL outpoint == current outpoint (fresh link)', async () => {
    const { component } = await setup({
      catTxid: CURRENT_TXID,
      catVout: '0',
      currentTarget: () => of(targetAt(CURRENT_TXID, 0)),
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(component.isStaleBid()).toBe(false);
  });

  it('isStaleBid is FALSE when URL has no intent-lock (legacy link, no stale check)', async () => {
    const { component } = await setup({
      currentTarget: () => of(targetAt(CURRENT_TXID, 0)),
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(component.isStaleBid()).toBe(false);
  });

  it('isStaleBid stays FALSE while the current-target lookup is loading (do NOT misfire before truth is known)', async () => {
    const { component } = await setup({
      catTxid: CURRENT_TXID,
      catVout: '0',
      currentTarget: () => EMPTY, // never emits
    });
    expect(component.isStaleBid()).toBe(false);
  });

  it('Buy button downgrades to "stale" when the bid is stale', async () => {
    const { component, walletService } = await setup({
      catTxid: CURRENT_TXID,
      catVout: '0',
      currentTarget: () => of(targetAt(OTHER_TXID, 0)),
      owner: () => of('bc1p-someone-else'),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(component.buyButtonState()).toBe('stale');
  });

  describe('sell ask prefill (cat21 mapping IDX-03)', () => {
    async function openSellWith(value: number | null) {
      const { fixture, component, walletService } = await setup({
        realTemplate: true,
        owner: () => of(WALLET_ORDINALS),
        cat: { catNumber: 68, txHash: MINT_TXID, value, fee: 1386, feeRate: 9.06, mintedAt: '2024-01-04T10:00:00.000Z' },
      });
      walletService.connectedWalletSubject.next(wallet());
      for (let i = 0; i < 5; i++) await Promise.resolve();
      fixture.detectChanges();
      expect(component.sellButtonState()).toBe('enabled');
      // The modal itself is not under test; the prefill is set before it opens.
      const open = jest.spyOn(TestBed.inject(NgbModal), 'open').mockReturnValue({} as never);
      component.openSellModal();
      expect(open).toHaveBeenCalledTimes(1);
      return component;
    }

    it('prefills the ask with the mint output value plus the mint fee', async () => {
      const component = await openSellWith(2312);
      expect(component.askInput()).toBe('3698');
    });

    it('leaves the ask empty while the mint output value is unknown (value null)', async () => {
      const component = await openSellWith(null);
      expect(component.askInput()).toBe('');
    });
  });

  it('Sell + Send buttons IGNORE stale: they are the current owner\'s actions', async () => {
    const { component, walletService } = await setup({
      catTxid: CURRENT_TXID,
      catVout: '0',
      currentTarget: () => of(targetAt(OTHER_TXID, 0)),
      owner: () => of(WALLET_ORDINALS), // wallet IS the current owner
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();
    // Sell/Send read live ownership; a stale URL doesn't stop the
    // owner from acting on their own cat.
    expect(component.sellButtonState()).toBe('enabled');
    expect(component.sendButtonState()).toBe('enabled');
  });

  it('buyQueryParams forwards the URL catOutpoint to place-bid (intent-lock survives the hop)', async () => {
    const { component } = await setup({
      catTxid: CURRENT_TXID,
      catVout: '0',
      ask: '21000',
      payTo: WALLET_PAYMENT,
    });
    const params = component.buyQueryParams() ?? {};
    expect(params['catTxid']).toBe(CURRENT_TXID);
    expect(params['catVout']).toBe('0');
    expect(params['payTo']).toBe(WALLET_PAYMENT);
    expect(params['askPrice']).toBe('21000');
  });

  it('buyQueryParams omits catOutpoint when URL didn\'t bring one (legacy)', async () => {
    const { component } = await setup({ ask: '21000' });
    const params = component.buyQueryParams() ?? {};
    expect(params['catTxid']).toBeUndefined();
    expect(params['catVout']).toBeUndefined();
  });
});


describe('Details: orderbook publish flow (Sell modal List → sign → POST)', () => {

  const TXID = 'aa'.repeat(32);

  it('a signing wallet gets the link only once the ask is listed, for the listed price', async () => {
    const { component, walletService, askService } = await setup({
      currentTarget: () => of(targetAt(TXID, 0)),
      btcUsd: 100_000,
      catsAtOutput: () => of([42]),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();
    component.onAskInputChange('21000');
    expect(component.canList()).toBe(true);
    expect(component.shareablePermalink()).toBeNull();

    askService.publishAsk.mockReturnValue(of({ id: 'x' } as never));
    component.onListClick();
    await settle();
    expect(component.shareablePermalink()).toBe(component.generatedPermalink());
    expect(component.shareablePermalink()).toContain('/cat/42?ask=21000');
    expect(component.listedSats()).toBe('21\u00a0000\u00a0sats ($21.00)');
  });

  it('a wallet without message signing cannot list, and gets the link for the price in the field', async () => {
    const { component, walletService } = await setup({
      currentTarget: () => of(targetAt(TXID, 0)),
    });
    walletService.connectedWalletSubject.next(wallet({ type: KnownOrdinalWalletType.wizz }));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    component.onAskInputChange('21000');
    expect(component.canList()).toBe(false);
    expect(component.shareablePermalink()).toContain('/cat/42?ask=21000');
  });

  it('List click invokes askService.publishAsk with the ask + current outpoint + cats bundle', async () => {
    const { component, walletService, askService } = await setup({
      currentTarget: () => of(targetAt(TXID, 0)),
      catsAtOutput: () => of([42]),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();

    component.onAskInputChange('21000');
    askService.publishAsk.mockReturnValue(of({ id: 'x' } as never));

    component.onListClick();
    await settle();
    expect(askService.publishAsk).toHaveBeenCalledTimes(1);
    expect(askService.publishAsk.mock.calls[0]?.[0]).toEqual({
      catNumber: 42,
      cats: [42],
      askSats: 21_000,
      catTxid: TXID,
      catVout: 0,
    });
  });

  it('Copy link after listing copies only: it does NOT list a second time', async () => {
    const { component, walletService, askService } = await setup({
      currentTarget: () => of(targetAt(TXID, 0)),
      catsAtOutput: () => of([42]),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();
    component.onAskInputChange('21000');
    askService.publishAsk.mockReturnValue(of({ id: 'x' } as never));
    component.onListClick();
    await settle();
    expect(askService.publishAsk).toHaveBeenCalledTimes(1);

    component.onCopyPermalinkClick();
    await settle();
    expect(askService.publishAsk).toHaveBeenCalledTimes(1);
  });

  it('publishAsk success → orderbookState becomes "success", no error', async () => {
    const { component, walletService, askService } = await setup({
      currentTarget: () => of(targetAt(TXID, 0)),
      catsAtOutput: () => of([42]),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();
    component.onAskInputChange('21000');
    askService.publishAsk.mockReturnValue(of({ id: 'x' } as never));

    component.onListClick();
    // The coin read is async; the ord + service chain after it is synchronous (of()).
    await settle();
    expect(component.orderbookState()).toBe('success');
    expect(component.orderbookError()).toBeNull();
  });

  it('publishAsk error → orderbookState becomes "error", orderbookError carries {code, detail}', async () => {
    const { component, walletService, askService } = await setup({
      currentTarget: () => of(targetAt(TXID, 0)),
      catsAtOutput: () => of([42]),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();
    component.onAskInputChange('21000');
    askService.publishAsk.mockReturnValue(
      throwError(() => ({ code: 'not-current-owner', detail: 'not owner' })),
    );

    component.onListClick();
    await settle();
    expect(component.orderbookState()).toBe('error');
    expect(component.orderbookError()).toEqual({ code: 'not-current-owner', detail: 'not owner' });
  });

  it('publishAsk bails when current outpoint has not resolved yet: state=error with a helpful message', async () => {
    const { component, walletService, askService } = await setup({
      currentTarget: () => EMPTY, // never emits
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();
    component.onAskInputChange('21000');

    component.onListClick();
    // askService NEVER called, we short-circuit before signing.
    expect(askService.publishAsk).not.toHaveBeenCalled();
    expect(component.orderbookState()).toBe('error');
    expect(component.orderbookError()?.detail).toContain('outpoint not yet resolved');
  });

  it('a new price clears a failed listing', async () => {
    const { component, walletService, askService } = await setup({
      currentTarget: () => of(targetAt(TXID, 0)),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 5; i++) await Promise.resolve();
    component.onAskInputChange('21000');
    askService.publishAsk.mockReturnValue(
      throwError(() => ({ code: 'wallet-signature-failed', detail: 'rejected' })),
    );
    component.onListClick();
    await settle();
    expect(component.orderbookState()).toBe('error');

    component.onAskInputChange('22000');
    expect(component.orderbookState()).toBe('idle');
    expect(component.orderbookError()).toBeNull();
  });
});


describe('Details: the cat coin is read with the accept rule before an ask', () => {

  const TXID = 'aa'.repeat(32);
  const OUTPOINT = `${TXID}:0`;

  /**
   * Cat #42 at offset 0 and cat #7 at offset 546 of one output: two sats, the
   * shape `inspectCatUtxoViaOrd` returns for a coin an accept refuses
   * ('offset-not-zero').
   */
  const twoCatsOnTwoSats = (outpoint: string): CatUtxoContent => ({
    indexed: true,
    spent: false,
    assets: [
      { kind: 'cat', catId: parseCatId('a'.repeat(64)), number: 42, satpoint: `${outpoint}:0`, sat: 1_000_000 },
      { kind: 'cat', catId: parseCatId('b'.repeat(64)), number: 7, satpoint: `${outpoint}:546`, sat: 1_000_546 },
    ],
    runeNames: [],
    runeBalances: null,
    rareSats: [],
    moreRareSats: false,
  });
  // ord's accept takes the coin once both cats are named; the item away from
  // offset 0 is what we refuse (SDK `offset-not-zero`).
  const REFUSAL = keepNumbersOnOneLine('Cat #7 does not sit on the first sat of this coin. A coin like this cannot be traded for now.');

  async function owner(catCoin?: (outpoint: string) => Promise<CatUtxoContent>, realTemplate = false) {
    const ctx = await setup({
      currentTarget: () => of(targetAt(TXID, 0)),
      catsAtOutput: () => of([42, 7]),
      owner: () => of(WALLET_ORDINALS),
      catCoin,
      realTemplate,
    });
    ctx.walletService.connectedWalletSubject.next(wallet({ ordinalsAddress: WALLET_ORDINALS, paymentAddress: WALLET_PAYMENT }));
    await settle();
    ctx.fixture.detectChanges();
    await settle();
    return ctx;
  }

  it('an owner whose cat outpoint is not resolved yet reads as checking, never as a failed read', async () => {
    const ctx = await setup({
      currentTarget: () => EMPTY, // the outpoint lookup has not answered
      owner: () => of(WALLET_ORDINALS),
    });
    ctx.walletService.connectedWalletSubject.next(wallet({ ordinalsAddress: WALLET_ORDINALS, paymentAddress: WALLET_PAYMENT }));
    await settle();
    expect(ctx.component.sellButtonState()).toBe('enabled');
    expect(ctx.component.catCoinState()).toBe('checking');
    expect(ctx.component.catCoinError()).toBeNull();
  });

  it('a coin with one cat reads as ok, and the read asked for the current outpoint', async () => {
    const { component, scanner } = await owner();
    expect(component.sellButtonState()).toBe('enabled');
    expect(scanner.inspectCatUtxo).toHaveBeenCalledWith(OUTPOINT);
    expect(component.catCoinState()).toBe('ok');
    expect(component.catCoinRefusal()).toBeNull();
  });

  it('a coin with a bonus cat and an inscription on the first sat reads as ok: the ask names all of them', async () => {
    const firstSat = (outpoint: string): CatUtxoContent => ({
      indexed: true,
      spent: false,
      assets: [
        { kind: 'cat', catId: parseCatId('a'.repeat(64)), number: 42, satpoint: `${outpoint}:0`, sat: 1_000_000 },
        { kind: 'cat', catId: parseCatId('b'.repeat(64)), number: 7, satpoint: `${outpoint}:0`, sat: 1_000_000 },
        { kind: 'inscription', inscriptionId: normalizeInscriptionId(`${'b'.repeat(64)}i0`), number: 9, satpoint: `${outpoint}:0`, sat: 1_000_000 },
      ],
      runeNames: [],
      runeBalances: null,
      rareSats: [],
      moreRareSats: false,
    });
    const { component } = await owner(async (o) => firstSat(o));
    expect(component.catCoinState()).toBe('ok');
    expect(component.catCoinRefusal()).toBeNull();
    expect(component.catCoinContent()?.assets.map((a) => a.number)).toEqual([42, 7, 9]);
  });

  it('a lone cat away from offset 0 is refused with the SDK sentence', async () => {
    const offCoinStart = (outpoint: string): CatUtxoContent => ({
      indexed: true,
      spent: false,
      assets: [{ kind: 'cat', catId: parseCatId('a'.repeat(64)), number: 42, satpoint: `${outpoint}:1`, sat: 1_000_001 }],
      runeNames: [],
      runeBalances: null,
      rareSats: [],
      moreRareSats: false,
    });
    const { component } = await owner(async (o) => offCoinStart(o));
    expect(component.catCoinState()).toBe('refused');
    expect(component.catCoinRefusal()?.text).toBe(keepNumbersOnOneLine('Cat #42 does not sit on the first sat of this coin. A coin like this cannot be traded for now.'));
  });

  it('a coin with a second cat on another sat is refused with the SDK sentence, before any click', async () => {
    const { component } = await owner(async (o) => twoCatsOnTwoSats(o));
    expect(component.catCoinState()).toBe('refused');
    expect(component.catCoinRefusal()?.text).toBe(REFUSAL);
    expect(component.catCoinContent()?.assets.map((a) => a.number)).toEqual([42, 7]);
  });

  it('a refused coin can neither be listed nor shared: no sign, no post, no link', async () => {
    const { component, askService } = await owner(async (o) => twoCatsOnTwoSats(o));
    component.onAskInputChange('21000');
    expect(component.canList()).toBe(false);
    component.onListClick();
    await settle();
    expect(askService.publishAsk).not.toHaveBeenCalled();
    // The click starts no publish at all: the refusal is already on screen.
    expect(component.orderbookState()).toBe('idle');
    expect(component.shareablePermalink()).toBeNull();
  });

  it('a coin spent after the modal read it is not listed: the click reads again, nothing is signed or posted', async () => {
    let spent = false;
    const { component, askService } = await owner(async (o) => ({ ...oneCatUtxo(o), spent }));
    expect(component.catCoinState()).toBe('ok');
    component.onAskInputChange('21000');
    spent = true;
    component.onListClick();
    await settle();
    expect(component.orderbookState()).toBe('error');
    expect(component.orderbookError()?.code).toBe('cat-coin-refused');
    expect(askService.publishAsk).not.toHaveBeenCalled();
    expect(component.shareablePermalink()).toBeNull();
  });

  it('the Sell modal shows the refusal, links both cats and offers neither List nor a link', async () => {
    const { fixture, component } = await owner(async (o) => twoCatsOnTwoSats(o), true);
    component.openSellModal();
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    const q = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);
    expect(q('sell-modal-coin-refused')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(`This cat can't be listed. ${REFUSAL}`.replace(/\s+/g, ' '));
    const links = [...document.body.querySelectorAll('[data-testid="sell-modal-sat-asset-cat"] a')].map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([['Cat #42', '/cat/42'], ['Cat #7', '/cat/7']]);
    component.onAskInputChange('21000');
    fixture.detectChanges();
    expect(q('sell-modal-list')).toBeNull();
    expect(q('sell-modal-ask-input')).toBeNull();
    expect(q('sell-modal-permalink')).toBeNull();
    // Close it while the page still exists, so the modal's teardown finds its DOM.
    component.closeSellModal();
    await settle();
  });

  it('a refusal that counts twelve inscriptions lists them, in the dialog and beside a refused listing', async () => {
    const crowded = (o: string): CatUtxoContent => ({
      ...oneCatUtxo(o, 42),
      assets: [...oneCatUtxo(o, 42).assets, ...inscriptionIds(12).map((inscriptionId) => ({ kind: 'inscription' as const, inscriptionId, number: 7, satpoint: `${o}:100`, sat: null }))],
    });
    let full = true;
    const { fixture, component } = await owner(async (o) => (full ? crowded(o) : oneCatUtxo(o, 42)), true);
    component.openSellModal();
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    const listed = (id: string) => openCounts(document.body.querySelector(`[data-testid="${id}"]`), () => fixture.detectChanges()).map((l) => l.items.map((i) => i.title));
    expect(listed('sell-modal-coin-refused-counts')).toEqual([inscriptionIds(12)]);
    component.closeSellModal();
    await settle();
    expect(component.orderbookErrorCounts()).toEqual([]);
    full = false;
    component.catCoinCheckResource.reload();
    await settle();
    component.onAskInputChange('21000');
    full = true;
    component.onListClick();
    await settle();
    expect(component.orderbookError()?.code).toBe('cat-coin-refused');
    expect(component.orderbookErrorCounts().map((c) => c.items.map((i) => i.id))).toEqual([inscriptionIds(12)]);
  });

  it('the Sell modal on a spent coin shows the SDK\'s sentence alone, without the lead-in', async () => {
    const { fixture, component } = await owner(async (o) => ({ ...oneCatUtxo(o, 42), spent: true }), true);
    component.openSellModal();
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    expect(document.body.querySelector('[data-testid="sell-modal-coin-refused"]')?.textContent?.replace(/\s+/g, ' ').trim())
      .toBe("This cat's coin has already been spent, so it cannot be listed for sale. Load the cat again.");
    expect(document.body.querySelector('[data-testid="sell-modal-list"]')).toBeNull();
    component.closeSellModal();
    await settle();
  });

  it.each([['999999', '999\u00a0999\u00a0sats'], ['1000000', '0.01000000\u00a0BTC']])('the List button names a price of %s typed sats as %s', async (typed, shown) => {
    const { fixture, component } = await owner(async (o) => oneCatUtxo(o, 42), true);
    component.openSellModal();
    fixture.detectChanges();
    await settle();
    component.onAskInputChange(typed);
    fixture.detectChanges();
    expect(document.body.querySelector('[data-testid="sell-modal-list"]')?.textContent?.replace(/[ \t\n]+/g, ' ').trim()).toBe(`List for ${shown}`);
    component.closeSellModal();
    await settle();
  });

  it('the Sell modal on a listable coin has one List button that names the price, and no link before listing', async () => {
    const { fixture, component } = await owner(async (o) => oneCatUtxo(o, 42), true);
    component.openSellModal();
    fixture.detectChanges();
    await settle();
    component.onAskInputChange('21000');
    fixture.detectChanges();
    const q = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);
    const list = q('sell-modal-list') as HTMLButtonElement;
    expect(list.textContent?.replace(/[ \t\n]+/g, ' ').trim()).toBe(`List for ${formatSatAmount(21_000)}`);
    expect(list.disabled).toBe(false);
    expect(q('sell-modal-permalink')).toBeNull();
    const wallet = silentWallet();
    fixture.detectChanges();
    expectWaitingBefore(document.body, q('sell-modal-list'));
    await wallet.answer();
    component.closeSellModal();
    await settle();
  });

  it('publishAsk reads the coin again: a coin refused at click time is not posted, and the error carries the sentence', async () => {
    // The first read (modal open) says one cat; by the click the coin reads refused.
    let reads = 0;
    const { component, askService, scanner } = await owner(async (o) => (reads++ === 0 ? oneCatUtxo(o, 42) : twoCatsOnTwoSats(o)));
    expect(component.catCoinState()).toBe('ok');
    component.onAskInputChange('21000');
    component.onListClick();
    await settle();
    expect(scanner.inspectCatUtxo).toHaveBeenCalledTimes(2);
    expect(askService.publishAsk).not.toHaveBeenCalled();
    expect(component.orderbookState()).toBe('error');
    expect(component.orderbookError()).toEqual({ code: 'cat-coin-refused', detail: REFUSAL });
  });

  // The orderbook row and the shared link name one price: the one the backend
  // accepted, whatever the field held while the wallet signed.
  it('a price typed while the wallet signs changes neither the listing nor the link: both name the listed price', async () => {
    const { component, askService } = await owner(async (o) => oneCatUtxo(o, 42));
    const posted = new Subject<{ id: string }>();
    askService.publishAsk.mockReturnValue(posted as never);
    component.onAskInputChange('50000');
    component.onListClick();
    await settle();
    expect(component.orderbookState()).toBe('signing');

    component.onAskInputChange('5000');
    expect(component.askInput()).toBe('50000');
    // A field that changes anyway (programmatic set) still does not move the link.
    component.askInput.set('5000');
    posted.next({ id: 'x' });
    await settle();

    expect(component.orderbookState()).toBe('success');
    expect(askService.publishAsk.mock.calls[0]?.[0]).toMatchObject({ askSats: 50_000 });
    expect(component.shareablePermalink()).toContain('ask=50000');
    expect(component.shareablePermalink()).not.toContain('ask=5000&');
  });

  it('the Sell modal locks the price field while the wallet signs', async () => {
    const { fixture, component, askService, walletService } = await owner(async (o) => oneCatUtxo(o, 42), true);
    askService.publishAsk.mockReturnValue(new Subject() as never);
    component.openSellModal();
    fixture.detectChanges();
    await settle();
    component.onAskInputChange('21000');
    fixture.detectChanges();
    const input = () => document.body.querySelector('[data-testid="sell-modal-ask-input"]') as HTMLInputElement;
    expect(input().disabled).toBe(false);

    component.onListClick();
    await settle();
    fixture.detectChanges();
    expect(component.orderbookState()).toBe('signing');
    expect(input().disabled).toBe(true);

    // Closing would not cancel the request, so neither X nor Escape does it.
    const q = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);
    expect(q('wallet-asked')?.textContent?.trim()).toBe(ASKED_TEXT);
    expect((document.body.querySelector('.btn-close') as HTMLButtonElement).disabled).toBe(true);
    component['modalRef']!.dismiss();
    await settle();
    expect(input()).not.toBeNull();
    // Nor does a wallet that disconnects meanwhile.
    walletService.connectedWalletSubject.next(null);
    fixture.detectChanges();
    await settle();
    expect(document.body.querySelector('.modal-body')).not.toBeNull();
    component.closeSellModal();
    await settle();
  });

  it('the Sell modal: the wallet leaves while it is asked, the notice stands, and "Stop waiting" ends it with nothing published', async () => {
    const { fixture, component, askService, walletService } = await owner(async (o) => oneCatUtxo(o, 42), true);
    const signed = new Subject<string>();
    const posted = jest.fn();
    askService.publishAsk.mockImplementation((() => TestBed.inject(OpenPublish)
      .run(walletService.connectedWallet$.getValue()!, signed, () => { posted(); return of({}); })) as never);
    const q = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);
    const render = async () => { fixture.detectChanges(); await settle(); fixture.detectChanges(); };
    component.openSellModal();
    await render();
    component.onAskInputChange('21000');
    component.onListClick();
    await render();
    expect(q('wallet-asked')?.textContent?.trim()).toBe(ASKED_TEXT);
    expect(q('request-left-open')).toBeNull();

    walletService.connectedWalletSubject.next(null);
    await render();
    expect(q('request-left-open')?.querySelector('p')?.textContent).toBe(REQUEST_LEFT_OPEN.disconnected);
    expect(q('wallet-asked')).toBeNull();
    // Without the owner's wallet the dialog says nothing about the coin and offers no link.
    for (const id of ['sell-modal-coin-error', 'sell-modal-permalink', 'sell-modal-no-signmessage']) expect(q(id)).toBeNull();
    // Connected again, the same wallet or another: the List button asks nobody a second time.
    for (const now of [wallet(), wallet({ ordinalsAddress: 'bc1p-other' })]) {
      walletService.connectedWalletSubject.next(now);
      await render();
      expect((q('sell-modal-list') as HTMLButtonElement).disabled).toBe(true);
      (q('sell-modal-list') as HTMLButtonElement).click();
      await render();
      expect(askService.publishAsk).toHaveBeenCalledTimes(1);
      walletService.connectedWalletSubject.next(null);
      await render();
    }
    (q('request-left-open-stop') as HTMLButtonElement).click();
    await settle();
    expect(component.askingWallet()).toBe(false);
    expect(component.orderbookError()).toEqual({ code: 'wallet-left-unpublished', detail: WALLET_LEFT_UNPUBLISHED });
    signed.next('late');
    await render();
    expect(posted).not.toHaveBeenCalled();
    // The dialog belongs to the owner's wallet; what happened is told on the page.
    expect(document.body.querySelector('.modal-body')).toBeNull();
    expect(q('wallet-left')?.textContent).toBe(WALLET_LEFT_UNPUBLISHED);
  });

  it('the Sell modal: a wallet that does not know this site any more closes the dialog, and the page says why', async () => {
    const { fixture, component, askService, walletService } = await owner(async (o) => oneCatUtxo(o, 42), true);
    const signed = new Subject<string>();
    askService.publishAsk.mockImplementation((() => TestBed.inject(OpenPublish)
      .run(walletService.connectedWallet$.getValue()!, signed, () => of({}))) as never);
    const q = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);
    const render = async () => { fixture.detectChanges(); await settle(); fixture.detectChanges(); };
    component.openSellModal();
    await render();
    component.onAskInputChange('21000');
    component.onListClick();
    await render();
    expect(component.askingWallet()).toBe(true);
    // The SDK forgets the wallet before it hands the error on.
    walletService.connectedWalletSubject.next(null);
    signed.error(new WalletNotConnectedError());
    await render();
    expect(component.askingWallet()).toBe(false);
    expect(document.body.querySelector('.modal-body')).toBeNull();
    expect(q('wallet-left')?.textContent).toBe(WALLET_NOT_CONNECTED);
  });
});


describe('Details: active orderbook ask badge', () => {

  it('activeAsk() is null when getAskForCat returns null', async () => {
    const { component, askService } = await setup();
    askService.getAskForCat.mockReturnValue(of(null));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(component.activeAsk()).toBeNull();
  });

  // Install the ask BEFORE fixture creation so the resource fires
  // once, with the real DTO, instead of null-then-reload dance.
  const setupWithAsk = async (catNumber: number) => {
    const ask = {
      id: 'x', catNumber, askSats: 21_000, payTo: WALLET_PAYMENT,
      catTxid: 'aa'.repeat(32), catVout: 0, ordinalsAddress: WALLET_ORDINALS,
      signedAt: 1_700_000_000, signature: 'sig', createdAt: '2026-07-19T10:00:00Z',
    };
    const s = await setup({ catNumber });
    s.askService.getAskForCat.mockReturnValue(of(ask));
    s.component.askResource.reload();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    s.fixture.detectChanges();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    return s;
  };

  it('activeAsk() carries the DTO when the backend has an ask for this cat', async () => {
    const { component } = await setupWithAsk(42);
    expect(component.activeAsk()?.catNumber).toBe(42);
    expect(component.activeAsk()?.askSats).toBe(21_000);
  });

  it('askBuyQueryParams forwards catNumber + askSats + payTo + outpoint (intent-lock survives to place-bid)', async () => {
    const { component } = await setupWithAsk(42);
    const params = component.askBuyQueryParams() ?? {};
    expect(params['catNumber']).toBe('42');
    expect(params['askPrice']).toBe('21000');
    expect(params['payTo']).toBe(WALLET_PAYMENT);
    expect(params['catTxid']).toBe('aa'.repeat(32));
    expect(params['catVout']).toBe('0');
  });

  it('askBuyQueryParams returns empty object when no active ask', async () => {
    const { component } = await setup();
    expect(component.askBuyQueryParams()).toEqual({});
  });
});

// ---------------------------------------------------------------------------

describe('Details: active bids panel (X.4)', () => {

  const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';

  const bidRow = (over: Partial<PersistedCat21Bid> = {}): PersistedCat21Bid => ({
    id: 'uuid-1',
    network: 'mainnet',
    catTxid: REAL_TXID,
    catVout: 0,
    cats: [42],
    headlineCatNumber: 42,
    bidSats: 21_000,
    buyerOrdinalsAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9',
    buyerPaymentAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8zeqchgx',
    sellerPaymentAddress: 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm',
    psbtBase64: 'cHNidP8B...',
    createdAt: '2026-07-22T10:00:00.000Z',
    ...over,
  });

  const setupWithBids = async (bids: PersistedCat21Bid[]) => {
    const s = await setup({
      catNumber: 42,
      currentTarget: () => of(targetAt(REAL_TXID, 0)),
      bids: () => of(bids),
    });
    // rxResourceFixed values update asynchronously, wait a few
    // microtask ticks + one detectChanges cycle for the resource
    // params observer to pick up the resolved currentTarget.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    s.fixture.detectChanges();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    return s;
  };

  it('hasBids() is false + activeBids() empty when the outpoint has no bids', async () => {
    const { component } = await setupWithBids([]);
    expect(component.hasBids()).toBe(false);
    expect(component.activeBids()).toEqual([]);
  });

  it('activeBids() reflects the backend response ordering', async () => {
    // Backend returns DESC by price; we trust that ordering.
    const { component } = await setupWithBids([
      bidRow({ id: 'a', bidSats: 30_000, buyerOrdinalsAddress: 'bc1p-a' }),
      bidRow({ id: 'b', bidSats: 21_000, buyerOrdinalsAddress: 'bc1p-b' }),
      bidRow({ id: 'c', bidSats: 15_000, buyerOrdinalsAddress: 'bc1p-c' }),
    ]);
    expect(component.hasBids()).toBe(true);
    expect(component.activeBids().map((b) => b.bidSats)).toEqual([30_000, 21_000, 15_000]);
  });

  it('highestBidSats() surfaces max(bidSats): the FOMO number', async () => {
    const { component } = await setupWithBids([
      bidRow({ id: 'a', bidSats: 30_000, buyerOrdinalsAddress: 'bc1p-a' }),
      bidRow({ id: 'b', bidSats: 100_000, buyerOrdinalsAddress: 'bc1p-b' }),
      bidRow({ id: 'c', bidSats: 15_000, buyerOrdinalsAddress: 'bc1p-c' }),
    ]);
    expect(component.highestBidSats()).toBe(100_000);
  });

  it('highestBidSats() is null when no bids', async () => {
    const { component } = await setupWithBids([]);
    expect(component.highestBidSats()).toBeNull();
  });

  it('acceptBidQueryParams threads the PSBT + outpoint into the accept-bid link (X.6)', async () => {
    const bid: PersistedCat21Bid = {
      id: 'uuid-x',
      network: 'mainnet',
      catTxid: REAL_TXID,
      catVout: 0,
      cats: [42],
      headlineCatNumber: 42,
      bidSats: 21_000,
      buyerOrdinalsAddress: 'bc1p-buyer',
      buyerPaymentAddress: 'bc1q-pay',
      sellerPaymentAddress: 'bc1q-seller-pay',
      psbtBase64: 'cHNidP8BAP0Y',
      createdAt: '2026-07-22T10:00:00Z',
    };
    const { component } = await setupWithBids([bid]);
    const params = component.acceptBidQueryParams(bid);
    // buildAcceptBidQueryParams should emit the base64 PSBT + catTxid + catVout
    // as separate string params, the exact key names live in the SDK but the
    // values must survive.
    const values = Object.values(params);
    expect(values).toContain('cHNidP8BAP0Y');
    expect(values).toContain(REAL_TXID);
    expect(values).toContain('0');
  });
});

// ---------------------------------------------------------------------------

describe('Details: publishAsk threads the cats bundle from ord (v3 flow)', () => {

  const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';

  it('fetches getCatsAtOutput + calls publishAsk with the cats array', async () => {
    const { component, askService, ordApi, walletService } = await setup({
      catNumber: 42,
      currentTarget: () => of(targetAt(REAL_TXID, 0)),
      catsAtOutput: () => of([0, 42, 100]),
    });
    // A connected SignMessage-capable wallet (default = Xverse) is
    // required to reach the publish path, walletCanSignMessage gates it.
    walletService.connectedWalletSubject.next(wallet());
    // Wait for currentTargetResource to resolve.
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const spy = jest.spyOn(askService, 'publishAsk').mockReturnValue(of({} as never));
    const catsSpy = jest.spyOn(ordApi, 'getCatsAtOutput');

    component.onAskInputChange('21000');
    component.onListClick();
    await settle();

    expect(catsSpy).toHaveBeenCalledWith(REAL_TXID, 0);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        catNumber: 42,
        cats: [0, 42, 100],
        catTxid: REAL_TXID,
        catVout: 0,
        askSats: 21_000,
      }),
    );
  });

  it('surfaces cats-bundle-drift when the current cat isn\'t in the fetched bundle', async () => {
    // ord reports cats [7, 100], cat #42 (the headline) is no longer
    // on this UTXO. Surface as `cats-bundle-drift` (same code the
    // backend uses) and DO NOT call publishAsk.
    const { component, askService, walletService } = await setup({
      catNumber: 42,
      currentTarget: () => of(targetAt(REAL_TXID, 0)),
      catsAtOutput: () => of([7, 100]),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const spy = jest.spyOn(askService, 'publishAsk');

    component.onAskInputChange('21000');
    component.onListClick();
    await settle();

    expect(spy).not.toHaveBeenCalled();
    expect(component.orderbookState()).toBe('error');
    expect(component.orderbookError()?.code).toBe('cats-bundle-drift');
  });

  it('surfaces cat-not-found when cat21-ord does not know the outpoint (null)', async () => {
    // getCatsAtOutput emits null for a 404: the UTXO is spent or not indexed.
    // Same code the backend answers for it, and nothing is signed or posted.
    const { component, askService, walletService } = await setup({
      catNumber: 42,
      currentTarget: () => of(targetAt(REAL_TXID, 0)),
      catsAtOutput: () => of(null),
    });
    walletService.connectedWalletSubject.next(wallet());
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const spy = jest.spyOn(askService, 'publishAsk');

    component.onAskInputChange('21000');
    component.onListClick();
    await settle();

    expect(spy).not.toHaveBeenCalled();
    expect(component.orderbookState()).toBe('error');
    expect(component.orderbookError()).toEqual({
      code: 'cat-not-found',
      detail: expect.stringContaining(`${REAL_TXID}:0`),
    });
  });
});

describe('Details: orderbook publish is gated by the SDK SignMessage capability', () => {

  const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';

  async function publishAttempt(walletType: KnownOrdinalWalletType) {
    const { component, askService, walletService } = await setup({
      catNumber: 42,
      currentTarget: () => of(targetAt(REAL_TXID, 0)),
      catsAtOutput: () => of([0, 42, 100]),
    });
    walletService.connectedWalletSubject.next(wallet({ type: walletType }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const spy = jest.spyOn(askService, 'publishAsk').mockReturnValue(of({} as never));
    component.onAskInputChange('21000');
    component.onListClick();
    await settle();
    return spy;
  }

  // The gate reads the matrix (supportsCapability(SignMessage)), not a
  // hardcoded wallet list, so it must block EVERY wallet the matrix marks
  // Unsupported for SignMessage, not just xpub.

  it('publishes for a SignMessage-capable wallet (Xverse, Adapter)', async () => {
    expect(await publishAttempt(KnownOrdinalWalletType.xverse)).toHaveBeenCalled();
  });

  it('does NOT publish for Wizz (matrix SignMessage=Unsupported)', async () => {
    expect(await publishAttempt(KnownOrdinalWalletType.wizz)).not.toHaveBeenCalled();
  });

  it('does NOT publish for Alby (matrix SignMessage=Unsupported)', async () => {
    expect(await publishAttempt(KnownOrdinalWalletType.alby)).not.toHaveBeenCalled();
  });

  it('does NOT publish for watch-only xpub (matrix SignMessage=Unsupported)', async () => {
    expect(await publishAttempt(KnownOrdinalWalletType.xpub)).not.toHaveBeenCalled();
  });
});

describe('Details: the page outline', () => {
  // The cat page's one h1 is the cat ("CAT 42"), rendered by the viewer in the
  // body type (c21-text-heading). Sections under it are h2: no skipped level.
  const outline = (el: HTMLElement) =>
    [...el.querySelectorAll('h1, h2, h3, h4, h5, h6')].map((h) => `${h.tagName}:${(h.textContent ?? '').replace(/\s+/g, ' ').trim()}`);

  it('a loaded cat page has exactly one h1, the cat number, and no level below h2 before it', async () => {
    const { fixture } = await setup({
      realTemplate: true,
      catNumber: 42,
      cat: { catNumber: 42, value: 546, fee: 40834, feeRate: 231.68, txHash: 'a'.repeat(64), vout: 0, blockHeight: 824_300, mintedAt: '2024-01-04T10:00:00.000Z' },
    });
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const h1s = [...el.querySelectorAll('h1')];
    expect(h1s.map((h) => h.textContent?.trim())).toEqual(['CAT 42']);
    const levels = outline(el).map((h) => Number(h[1]));
    levels.forEach((l, i) => expect(l).toBeLessThanOrEqual((levels[i - 1] ?? 0) + 1));
  });

  it('with open bids, the bids section is an h2 under the cat\'s one h1', async () => {
    const txid = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';
    const bid: PersistedCat21Bid = {
      id: 'uuid-1', network: 'mainnet', catTxid: txid, catVout: 0, cats: [42], headlineCatNumber: 42, bidSats: 21_000,
      buyerOrdinalsAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9',
      buyerPaymentAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8zeqchgx',
      sellerPaymentAddress: 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm',
      psbtBase64: 'cHNidP8B...', createdAt: '2026-07-22T10:00:00.000Z',
    };
    const { fixture } = await setup({
      realTemplate: true,
      catNumber: 42,
      cat: { catNumber: 42, value: 546, fee: 40834, feeRate: 231.68, txHash: txid, vout: 0, blockHeight: 824_300, mintedAt: '2024-01-04T10:00:00.000Z' },
      currentTarget: () => of(targetAt(txid, 0)),
      bids: () => of([bid]),
      btcUsd: 100_000,
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    fixture.detectChanges();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="cat-bids-panel"]')).not.toBeNull();
    const o = outline(el);
    expect(o.filter((h) => h.startsWith('H1'))).toEqual(['H1:CAT 42']);
    expect(o).toContain('H2:1 bid on this cat, highest: 21 000 sats ($21.00)');
    expect(el.querySelector('[data-testid="cat-bids-row-price"]')?.textContent?.trim()).toBe('21\u00a0000\u00a0sats$21.00');
    const levels = o.map((h) => Number(h[1]));
    levels.forEach((l, i) => expect(l).toBeLessThanOrEqual((levels[i - 1] ?? 0) + 1));
  });

  /** The page after the indexer answered the cat request with `status` (0: no answer at all). */
  async function afterAnswer(status: number) {
    const { fixture, api } = await setup({ realTemplate: true, catNumber: 999_999 });
    api.catsControllerGetCatByNumber.mockReturnValue(throwError(() => new HttpErrorResponse({ status })));
    fixture.componentRef.setInput('catNumber', 999_998);
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, api, el: fixture.nativeElement as HTMLElement };
  }
  const h1s = (el: HTMLElement) => [...el.querySelectorAll('h1')].map((h) => h.textContent?.trim());

  it.each([404, 400])('a cat that does not exist has one h1 saying so (%i)', async (status) => {
    const { el } = await afterAnswer(status);
    expect(h1s(el)).toEqual(['Cat not found.']);
  });

  it.each([0, 429, 500, 503])('a cat the indexer could not read (%i) is not called missing, and Try again reads it again', async (status) => {
    const { el, api, fixture } = await afterAnswer(status);
    expect(h1s(el)).toEqual(['Cat 999998']);
    expect(el.querySelector('[data-testid="cat-load-failed"] p')?.textContent?.replace(/\s+/g, ' ').trim()).toBe("Couldn't load this cat right now. Try again");
    const asked = api.catsControllerGetCatByNumber.mock.calls.length;
    el.querySelector<HTMLButtonElement>('[data-testid="cat-load-retry"]')?.click();
    await fixture.whenStable();
    expect(api.catsControllerGetCatByNumber.mock.calls.slice(asked)).toEqual([[999_998]]);
  });
});

describe('Details: prices show sats and their USD value', () => {
  const ASK = { id: 'l1', catNumber: 42, cats: [42], askSats: 12_582, catTxid: 'a'.repeat(64), catVout: 0 };
  // The SDK formatter groups sats and joins the unit with no-break spaces (U+00A0), so a price never wraps.
  const text = (fixture: { nativeElement: HTMLElement }, testid: string) =>
    fixture.nativeElement.querySelector(`[data-testid="${testid}"]`)?.textContent?.trim();

  it('the orderbook ask reads "Listed for 12 582 sats ($12.58)" at 100 000 USD per BTC', async () => {
    const { fixture } = await setup({ realTemplate: true, activeAsk: ASK, btcUsd: 100_000 });
    expect(text(fixture, 'cat-active-ask-price')).toBe('Listed for 12\u00a0582\u00a0sats ($12.58)');
  });

  it('without a rate the USD half is left out, never shown as 0', async () => {
    const { fixture } = await setup({ realTemplate: true, activeAsk: ASK, btcUsd: null });
    expect(text(fixture, 'cat-active-ask-price')).toBe('Listed for 12\u00a0582\u00a0sats');
  });

  it('the ?ask= banner shows the same shape', async () => {
    const { fixture } = await setup({ realTemplate: true, ask: '21000', btcUsd: 100_000 });
    expect(text(fixture, 'ask-banner-price')).toBe('This cat is listed for 21\u00a0000\u00a0sats ($21.00).');
  });
});
