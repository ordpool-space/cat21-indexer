/**
 * @test-kind unit
 * Real:   PlaceBid component; the SDK Cat21CreateBidOrchestrator (funding recommendation, simulation, bid build
 *         and buyer signing run for real against the test wallet's keys)
 * Faked:  orchestrator ports getUtxos / scan -> fakePorts (testing/orchestrator-ports.fixtures; SDK port types)
 *         window.Cat21Provider (the wallet API) -> installFakeCat21Provider, signing with the test wallet's keys
 *         UtxoContentScanner -> ScannerStub (testing/scanner.fixtures)
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         CatUtxoLookupService, OrdApiService, Cat21BidsService -> hand-written stubs (sibling modules)
 * Proves: the seller payment address comes from the URL or the user, never from the on-chain owner; a moved cat
 *         marks the bid stale; a real buyer-signed bid is posted to the orderbook with the live cats bundle, and a
 *         drifted, unknown or unreadable bundle is not; the seller receives price + the cat's real value; the expert
 *         picker follows the SDK's funding verdict
 */
import { jest, describe, it, expect, afterEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { Observable, of, throwError } from 'rxjs';

import { BidTargetCat, Cat21CreateBidOrchestrator, estimateMakeBidBeforeConnect, LEDGER_LABELS, Network, parseCatId, UtxoContentScanner, WalletInfo, WalletService, keepNumbersOnOneLine } from 'ordpool-sdk';

import { bitcoinNetwork, cat21Config } from '../../../shared/sdk-tokens';
import { PlaceBid } from './place-bid';
import { Cat21BidsService, PersistedCat21Bid, PostBidArgs } from '../../../shared/cat21-bids.service';
import { CatUtxoLookupService } from '../../../shared/cat-utxo-lookup.service';
import { OrdApiService } from '../../../shared/ord-api.service';
import { WalletServiceStub } from '../../../testing/wallet.fixtures';
import { ScannerStub } from '../../../testing/scanner.fixtures';
import { assetsVerdict, fakePorts, FakePorts, oneCatUtxo } from '../../../testing/orchestrator-ports.fixtures';
import { inscriptionIds } from '../../../testing/counted-assets';
import {
  TEST_ORDINALS_ADDRESS,
  TEST_PAYMENT_ADDRESS,
  fundingCoin,
  installFakeCat21Provider,
  oneAddressTestWallet,
  testWallet,
} from '../../../testing/test-wallet.fixtures';

class OrdApiServiceStub {
  private catsAtOutputImpl: (txid: string, vout: number) => Observable<number[] | null> = () => of([]);
  setCatsAtOutput(fn: (txid: string, vout: number) => Observable<number[] | null>) {
    this.catsAtOutputImpl = fn;
  }
  getCatsAtOutput = (txid: string, vout: number) => this.catsAtOutputImpl(txid, vout);
  getCurrentOwner = jest.fn();
  getOutput = jest.fn();
}

class Cat21BidsServiceStub {
  postBid = jest.fn((_: PostBidArgs) => of({} as PersistedCat21Bid));
  getBidsForOutpoint = jest.fn();
  deleteBid = jest.fn();
}

// ---------------------------------------------------------------------------
// Distinct addresses ARE THE POINT of this spec. Splitting them ensures
// any "auto-fill payment address from the cat's on-chain owner lookup"
// regression re-appearing is caught: the on-chain owner returns the
// ordinals address, and that value must NEVER flow into sellerPaymentAddress.
// See SDK CLAUDE.md HARD RULE "Never derive a payment address from an
// on-chain lookup".
// ---------------------------------------------------------------------------

// The on-chain owner of any given cat is the seller's ordinals address
// (cats live on the ordinals key per ordinal theory). We hand this
// string to `getTargetByNumber(...).sellerAddress`, the same shape ord
// returns in production.
const CAT_OWNER_ORDINALS_ADDRESS = 'bc1p85ra9kv6a48yvk4mq4hx08wxk6t32tdjw9ylahergexkymsc3uwsdrx6sh';

/** The seller's cat sits on a real P2TR output; its key is not the test wallet's. */
const SELLER_CAT_SCRIPT = btc.p2tr(schnorr.getPublicKey(hex.decode('31'.repeat(32))), undefined, btc.NETWORK).script;
/** Where the seller wants to be paid: a real P2WPKH address of a seller key. */
const SELLER_PAYMENT_ADDRESS = btc.p2wpkh(secp256k1.getPublicKey(hex.decode('32'.repeat(32)), true), btc.NETWORK).address!;

const CAT_TXID = 'aa'.repeat(32);
const PRICE = 21_000;
const FEE_RATE = 5;

function target(over: Partial<BidTargetCat> = {}): BidTargetCat {
  return {
    catNumber: 42,
    txid: CAT_TXID,
    vout: 0,
    value: 546,
    scriptPubKey: SELLER_CAT_SCRIPT,
    ...over,
  };
}

class LookupStub {
  readonly getTargetByNumberImpl = jest.fn((_: number) =>
    of({ target: target(), sellerAddress: CAT_OWNER_ORDINALS_ADDRESS }),
  );
  getTargetByNumber = (n: number) => this.getTargetByNumberImpl(n);
  getMyHoldings = jest.fn();
}

let provider: ReturnType<typeof installFakeCat21Provider> | null = null;

afterEach(() => {
  provider?.restore();
  provider = null;
});

/**
 * Mount PlaceBid on a REAL create-bid orchestrator built from faked ports.
 * Spies call through, so the orchestrator keeps its real behaviour.
 */
async function mount(opts: { ports?: FakePorts; ordApi?: OrdApiServiceStub; bidsService?: Cat21BidsServiceStub } = {}) {
  const ports = opts.ports ?? fakePorts([fundingCoin(100_000, 0x41)], target().catNumber);
  const orchestrator = new Cat21CreateBidOrchestrator(ports);
  const spies = {
    setTargetCat: jest.spyOn(orchestrator, 'setTargetCat'),
    setSellerPaymentAddress: jest.spyOn(orchestrator, 'setSellerPaymentAddress'),
    setPriceSats: jest.spyOn(orchestrator, 'setPriceSats'),
  };
  const walletService = new WalletServiceStub();
  const lookup = new LookupStub();
  const ordApi = opts.ordApi ?? new OrdApiServiceStub();
  const bidsService = opts.bidsService ?? new Cat21BidsServiceStub();

  await TestBed.configureTestingModule({
    imports: [PlaceBid],
    providers: [
      provideHttpClient(),
      provideRouter([]),
      { provide: Cat21CreateBidOrchestrator, useValue: orchestrator },
      { provide: UtxoContentScanner, useValue: new ScannerStub() },
      { provide: WalletService, useValue: walletService },
      { provide: CatUtxoLookupService, useValue: lookup },
      { provide: OrdApiService, useValue: ordApi },
      { provide: Cat21BidsService, useValue: bidsService },
      { provide: cat21Config, useValue: { ordApiUrl: 't', cat21OrdApiUrl: 't' } },
      { provide: bitcoinNetwork, useValue: Network.Mainnet },
    ],
  })
    // Skip the template: this spec tests component logic, not the UI.
    .overrideComponent(PlaceBid, { set: { template: '', imports: [] } })
    .compileComponents();

  const fixture = TestBed.createComponent(PlaceBid);
  const component = fixture.componentInstance;
  fixture.detectChanges();

  /** Flush effects and microtasks until `done()` holds; fails loudly instead of hanging. */
  async function until(done: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 500; i++) {
      fixture.detectChanges();
      if (done()) return;
      await Promise.resolve();
    }
    throw new Error(`never reached: ${what}`);
  }

  /** Connect a wallet and wait for its UTXOs to load. */
  async function connect(w: WalletInfo = testWallet()): Promise<void> {
    walletService.connectedWalletSubject.next(w);
    await until(() => component.state() === 'ready', 'wallet ready');
  }

  /** Fill every input the orchestrator needs to price the bid and wait for the verdict. */
  async function fillBid(t: BidTargetCat = target()): Promise<void> {
    orchestrator.setTargetCat(t);
    component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    component.onPriceSatsChange(String(PRICE));
    orchestrator.setFeeRate(FEE_RATE);
    await until(() => component.buyerFundingRecommendation().status !== 'scanning', 'funding verdict');
    // The page names everything the preview listed; the preview with those names is the one a bid uses.
    await until(() => orchestrator.getSnapshot().expectedInscriptionIds !== null && orchestrator.getSnapshot().previewUpToDate, 'coin named');
  }

  return { fixture, component, orchestrator, spies, ports, walletService, lookup, ordApi, bidsService, until, connect, fillBid };
}

describe('PlaceBid regression: sellerPaymentAddress never derived from on-chain owner', () => {

  it('does NOT call setSellerPaymentAddress with the cat owner address after a lookup', async () => {
    const { component, spies, lookup, orchestrator } = await mount();
    // Arrange: buyer types a cat number; lookup returns the ordinals
    // address ord provided (= current owner).
    component.draft.update((d) => ({ ...d, catNumberInput: '42' }));

    // Act: this is the code path the buyer hits clicking "Look up cat".
    component.onLookupCatClick();

    // Assert 1: the ONE regression that must hold. Every call to
    // setSellerPaymentAddress (past + future) must NOT carry the
    // on-chain owner address, and the orchestrator does not hold it.
    for (const call of spies.setSellerPaymentAddress.mock.calls) {
      expect(call[0]).not.toBe(CAT_OWNER_ORDINALS_ADDRESS);
    }
    expect(orchestrator.getSnapshot().sellerPaymentAddress).toBeNull();

    // Assert 2: the ord lookup itself DID run (this test is not a
    // vacuous no-op because the subscriber never fired).
    expect(lookup.getTargetByNumberImpl).toHaveBeenCalledWith(42);

    // Assert 3: setTargetCat's FINAL call receives the parsed target
    // (that part of the lookup is legitimate: the target's txid + vout
    // + scriptPubKey are cat-outpoint context, not address-type
    // context). The lookup first clears with `null` then sets the
    // resolved target.
    expect(spies.setTargetCat).toHaveBeenCalledTimes(2);
    const calls = spies.setTargetCat.mock.calls;
    expect(calls[0]![0]).toBeNull();
    expect((calls[1]![0] as BidTargetCat).catNumber).toBe(42);
    expect(orchestrator.getSnapshot().targetCat?.catNumber).toBe(42);
  });

  it('does propagate a URL-supplied payTo into the orchestrator (the correct source)', async () => {
    const { fixture, spies, orchestrator, connect } = await mount();
    // The `payTo` URL param comes from the seller's own wallet at
    // sell-modal-open time: that's the sanctioned source for the
    // payment address. Prove this input signal path DOES reach the
    // orchestrator so the bug fix doesn't cut off the intended flow.
    fixture.componentRef.setInput('catNumber', '42');
    fixture.componentRef.setInput('payTo', SELLER_PAYMENT_ADDRESS);
    // The prefill effect reads `this.connectedWallet()`, sourced from
    // WalletService.connectedWallet$.
    await connect();

    const paymentCalls = spies.setSellerPaymentAddress.mock.calls.map((c) => c[0]);
    expect(paymentCalls).toContain(SELLER_PAYMENT_ADDRESS);
    // And critically: NOT the ordinals address.
    expect(paymentCalls).not.toContain(TEST_ORDINALS_ADDRESS);
    expect(paymentCalls).not.toContain(CAT_OWNER_ORDINALS_ADDRESS);
    expect(orchestrator.getSnapshot().sellerPaymentAddress).toBe(SELLER_PAYMENT_ADDRESS);
  });
});

describe('PlaceBid: a seller link and the form', () => {
  const OTHER_PAYMENT_ADDRESS = btc.p2wpkh(secp256k1.getPublicKey(hex.decode('33'.repeat(32)), true), btc.NETWORK).address!;
  type Mounted = Awaited<ReturnType<typeof mount>>;

  function openLink({ fixture }: Mounted, link: Record<string, string>): void {
    for (const [key, value] of Object.entries(link)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
  }
  /** What the SDK would bid. */
  const held = ({ orchestrator }: Mounted) => {
    const { targetCat, priceSats, sellerPaymentAddress } = orchestrator.getSnapshot();
    return { cat: targetCat?.catNumber ?? null, priceSats, payTo: sellerPaymentAddress };
  };
  const LINK = { catNumber: '42', askPrice: String(PRICE), payTo: SELLER_PAYMENT_ADDRESS };
  const FROM_LINK = { catNumberInput: '42', priceSatsInput: String(PRICE), sellerPaymentAddressInput: SELLER_PAYMENT_ADDRESS };
  const HELD = { cat: 42, priceSats: PRICE, payTo: SELLER_PAYMENT_ADDRESS };

  it('fills the cat, the price and the address before a wallet is connected, and says where they come from', async () => {
    const m = await mount();
    openLink(m, LINK);
    expect(m.component.draft()).toEqual(FROM_LINK);
    expect(m.component.resolvedSellerAddress()).toBe(CAT_OWNER_ORDINALS_ADDRESS);
    expect(held(m)).toEqual(HELD);
    expect([m.component.showRespondingToAskBanner(), m.component.priceFromLink(), m.component.payToFromLink()]).toEqual([true, true, true]);
  });

  it('a link to a cat that has moved is told as out of date before a wallet is connected', async () => {
    const m = await mount();
    openLink(m, { ...LINK, catTxid: 'bb'.repeat(32), catVout: '0' });
    expect(m.component.staleBid()).toBe(true);
  });

  it('a link without a price does not claim that the price comes from it', async () => {
    const m = await mount();
    openLink(m, { catNumber: '42', fromAsk: '1' });
    expect([m.component.showRespondingToAskBanner(), m.component.priceFromLink(), m.component.payToFromLink()]).toEqual([false, false, false]);
  });

  it.each([false, true])('an amount and an address the link has wrong stand in their fields and are refused there, wallet connected: %s', async (connected) => {
    const m = await mount();
    if (connected) await m.connect();
    openLink(m, { catNumber: '42', askPrice: '21,000', payTo: 'bc1qnope' });
    expect(m.component.draft()).toEqual({ catNumberInput: '42', priceSatsInput: '21,000', sellerPaymentAddressInput: 'bc1qnope' });
    expect([m.component.priceFromLink(), m.component.payToFromLink(), m.component.showRespondingToAskBanner()]).toEqual([true, true, false]);
    expect([m.component.priceError(), m.component.payToMalformed()]).toEqual(['Enter whole sats without a comma or a point, for example 21\u00a0000.', true]);
    expect(held(m)).toEqual({ cat: 42, priceSats: null, payTo: null });
    m.component.onPriceSatsChange('21000');
    m.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    expect([m.component.priceSats(), m.component.sellerPaymentAddress(), m.component.priceFromLink()]).toEqual([21_000, SELLER_PAYMENT_ADDRESS, false]);
  });

  it('values changed by the person are no longer called the link\'s, and connecting keeps them', async () => {
    const m = await mount();
    openLink(m, LINK);
    m.component.onPriceSatsChange('30 000');
    m.component.onSellerPaymentAddressChange(OTHER_PAYMENT_ADDRESS);
    expect([m.component.priceFromLink(), m.component.payToFromLink()]).toEqual([false, false]);
    await m.connect();
    expect(m.component.draft()).toEqual({ catNumberInput: '42', priceSatsInput: '30 000', sellerPaymentAddressInput: OTHER_PAYMENT_ADDRESS });
    expect(held(m)).toEqual({ cat: 42, priceSats: 30_000, payTo: OTHER_PAYMENT_ADDRESS });
  });

  it.each([
    ['price', (c: PlaceBid) => c.onPriceSatsChange('42 000'), (c: PlaceBid) => c.onPriceSatsChange(String(PRICE))],
    ['cat', (c: PlaceBid) => c.onCatNumberChange('43'), (c: PlaceBid) => c.onCatNumberChange('42')],
  ])('the sentence about the seller\'s ask goes once the %s is another one, and comes back with it', async (_field, change, back) => {
    const m = await mount();
    openLink(m, LINK);
    change(m.component);
    expect(m.component.showRespondingToAskBanner()).toBe(false);
    back(m.component);
    expect(m.component.showRespondingToAskBanner()).toBe(true);
  });

  it('what was typed before connecting is still what the bid is made of after connecting', async () => {
    const m = await mount();
    m.component.onCatNumberChange('42');
    m.component.onLookupCatClick();
    m.component.onPriceSatsChange(String(PRICE));
    m.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    await m.connect();
    expect(m.component.draft()).toEqual(FROM_LINK);
    expect(held(m)).toEqual(HELD);
  });

  it('after a disconnect the form shows the link again', async () => {
    const m = await mount();
    openLink(m, LINK);
    await m.connect();
    m.component.onPriceSatsChange('30000');
    m.walletService.connectedWalletSubject.next(null);
    await m.until(() => m.component.state() === 'idle', 'disconnected');
    expect(m.component.draft()).toEqual(FROM_LINK);
    expect(held(m)).toEqual(HELD);
  });

  it('the button says what is missing, and nothing reaches the SDK while a field and the bid differ', async () => {
    const m = await mount();
    await m.connect();
    expect(m.component.fieldProblem()).toBe('Enter a cat number and look it up.');
    await m.fillBid();
    expect(m.component.fieldProblem()).toBeNull();
    const createBid = jest.spyOn(m.orchestrator, 'createBid').mockRejectedValue(new Error('not in this test'));

    m.component.onPriceSatsChange('');
    expect([m.component.fieldProblem(), m.component.bidCost(), m.component.sellerReceivesSats()]).toEqual(['Enter your bid.', null, null]);
    await m.component.onCreateBidClick();
    m.component.onPriceSatsChange(String(PRICE));

    m.component.onSellerPaymentAddressChange('');
    expect([m.component.fieldProblem(), m.component.bidCost()]).toEqual(["Enter the seller's payment address.", null]);
    await m.component.onCreateBidClick();
    m.component.onSellerPaymentAddressChange('bc1qnope');
    expect(m.component.fieldProblem()).toBe("The seller's payment address is not a Bitcoin address.");
    await m.component.onCreateBidClick();
    m.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);

    // The SDK's copy moves away from the fields behind the page's back.
    m.orchestrator.setPriceSats(PRICE * 10);
    expect([m.component.priceSats(), m.component.canCreateBid()]).toEqual([null, false]);
    await m.component.onCreateBidClick();
    m.orchestrator.setPriceSats(PRICE);
    m.orchestrator.setSellerPaymentAddress(OTHER_PAYMENT_ADDRESS);
    await m.component.onCreateBidClick();
    expect(createBid).not.toHaveBeenCalled();

    m.orchestrator.setSellerPaymentAddress(SELLER_PAYMENT_ADDRESS);
    await m.component.onCreateBidClick();
    expect(createBid).toHaveBeenCalledTimes(1);
  });

  it('from the click until the bid is made or refused the fields are held and no second bid starts', async () => {
    const m = await mount();
    await m.connect();
    await m.fillBid();
    let refuse: (err: Error) => void = () => undefined;
    jest.spyOn(m.orchestrator, 'createBid').mockReturnValue(new Promise((_, reject) => { refuse = reject; }));
    const clicked = m.component.onCreateBidClick();
    expect([m.component.fieldsHeld(), m.component.canCreateBid()]).toEqual([true, false]);
    refuse(new Error('refused'));
    await clicked;
    expect([m.component.fieldsHeld(), m.component.canCreateBid()]).toEqual([false, true]);
  });

  it.each(['7,000', '7.5', '7 cats'])('the cat number "%s" is refused instead of looking up #7', async (typed) => {
    const m = await mount();
    m.component.onCatNumberChange(typed);
    m.component.onLookupCatClick();
    expect(m.component.lookupError()).toBe('Enter the cat number in digits only.');
    expect(m.lookup.getTargetByNumberImpl).not.toHaveBeenCalled();
  });

  it('text that is no address pays nobody, instead of the address from before the edit', async () => {
    const m = await mount();
    openLink(m, LINK);
    m.component.onSellerPaymentAddressChange('bc1qnope');
    expect(held(m).payTo).toBeNull();
    expect(m.component.payToMalformed()).toBe(true);
    m.component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    expect(held(m).payTo).toBe(SELLER_PAYMENT_ADDRESS);
    expect(m.component.payToMalformed()).toBe(false);
  });

  it.each(['', '21,000', '21.000', '0.5', '0', '1e6', 'abc'])('the price "%s" is no price, and the bid cannot be made with the one from before', async (typed) => {
    const m = await mount();
    await m.connect();
    await m.fillBid();
    expect(m.component.canCreateBid()).toBe(true);
    m.component.onPriceSatsChange(typed);
    expect([m.component.priceSats(), m.component.canCreateBid()]).toEqual([null, false]);
    m.component.onPriceSatsChange(String(PRICE));
    expect([m.component.priceSats(), m.component.canCreateBid()]).toEqual([PRICE, true]);
  });
});

describe('PlaceBid: catOutpoint intent-lock (stale detection)', () => {

  const URL_TXID = 'aa'.repeat(32); // outpoint the seller's link was pinned to
  const OTHER_TXID = 'bb'.repeat(32); // cat's current outpoint (differs → stale)

  it('URL-supplied catTxid + catVout parse via linkedOutpoint()', async () => {
    const { fixture } = await mount();
    fixture.componentRef.setInput('catTxid', URL_TXID);
    fixture.componentRef.setInput('catVout', '0');
    fixture.detectChanges();
    expect(fixture.componentInstance.linkedOutpoint()).toEqual({ txid: URL_TXID, vout: 0 });
  });

  it('staleBid=true when URL outpoint ≠ orchestrator targetCat outpoint (cat moved)', async () => {
    const { fixture, component, orchestrator, connect, fillBid } = await mount();
    fixture.componentRef.setInput('catTxid', URL_TXID);
    fixture.componentRef.setInput('catVout', '0');
    await connect();
    // The on-chain lookup completes with a DIFFERENT outpoint (the cat
    // has moved since the URL was minted). Everything else is ready, so
    // the stale lock is the only thing keeping the CTA disabled.
    await fillBid(target({ txid: OTHER_TXID, vout: 0 }));
    expect(orchestrator.getSnapshot().simulation).not.toBeNull();

    expect(component.staleBid()).toBe(true);
    expect(component.canCreateBid()).toBe(false);
  });

  it('staleBid=false when URL outpoint == orchestrator targetCat outpoint (fresh link)', async () => {
    const { fixture, component, connect, fillBid } = await mount();
    fixture.componentRef.setInput('catTxid', URL_TXID);
    fixture.componentRef.setInput('catVout', '0');
    await connect();
    await fillBid(target({ txid: URL_TXID, vout: 0 }));

    expect(component.staleBid()).toBe(false);
    // The same fully-filled form IS creatable when the link is fresh.
    expect(component.canCreateBid()).toBe(true);
  });

  it('staleBid=false when URL has no intent-lock (legacy link: no stale check)', async () => {
    const { component, orchestrator, fixture } = await mount();
    orchestrator.setTargetCat(target({ txid: OTHER_TXID, vout: 0 }));
    fixture.detectChanges();

    expect(component.linkedOutpoint()).toBeNull();
    expect(component.staleBid()).toBe(false);
  });

  it('staleBid=false while the lookup has not resolved (do NOT block the form before truth is known)', async () => {
    const { fixture, component } = await mount();
    fixture.componentRef.setInput('catTxid', URL_TXID);
    fixture.componentRef.setInput('catVout', '0');
    // targetCat stays null (lookup in flight).
    fixture.detectChanges();

    expect(component.targetCat()).toBeNull();
    expect(component.staleBid()).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('PlaceBid: Post to the orderbook (X.5)', () => {

  async function setupOrderbook(opts: {
    withBid?: boolean;
    catsAtOutput?: (txid: string, vout: number) => Observable<number[] | null>;
    onPost?: (args: PostBidArgs) => Observable<PersistedCat21Bid>;
  } = {}) {
    const ordApi = new OrdApiServiceStub();
    const bidsService = new Cat21BidsServiceStub();
    if (opts.catsAtOutput) ordApi.setCatsAtOutput(opts.catsAtOutput);
    if (opts.onPost) bidsService.postBid = jest.fn(opts.onPost) as never;

    const ctx = await mount({ ordApi, bidsService });
    await ctx.connect();

    if (opts.withBid !== false) {
      // A completed bid flow: target, seller-payment address, price and
      // fee rate set; the wallet buyer-signs the real bid PSBT.
      provider = installFakeCat21Provider();
      await ctx.fillBid(target({ txid: CAT_TXID, vout: 0 }));
      expect(ctx.component.canCreateBid()).toBe(true);
      await ctx.component.onCreateBidClick();
      await ctx.until(() => ctx.component.bidArtifact() !== null, 'bid artifact');
    }
    return { ...ctx, bidsService, ordApi };
  }

  /** Let the publish chain (ord lookup, then POST) settle. */
  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }

  it('canPostToOrderbook() is false without a bid artifact', async () => {
    const { component } = await setupOrderbook({ withBid: false });
    expect(component.bidArtifact()).toBeNull();
    expect(component.canPostToOrderbook()).toBe(false);
  });

  it('canPostToOrderbook() is true once the bid artifact + target are set', async () => {
    const { component } = await setupOrderbook({ catsAtOutput: () => of([42]) });
    expect(component.canPostToOrderbook()).toBe(true);
  });

  it('the bid artifact is the wallet-signed buyer PSBT: input 1 signed, the seller\'s cat input left for the seller', async () => {
    const { component } = await setupOrderbook({ catsAtOutput: () => of([42]) });
    expect(provider!.requests.map((r) => r.signAtIndex)).toEqual([[1]]);
    const tx = btc.Transaction.fromPSBT(hex.decode(component.bidArtifact()!.hex));
    expect(hex.encode(tx.getInput(0).txid!)).toBe(CAT_TXID);
    // The seller's cat input (0) is left entirely for the seller: unsigned and
    // not finalised.
    expect(tx.getInput(0).partialSig ?? tx.getInput(0).tapKeySig).toBeUndefined();
    expect(tx.getInput(0).finalScriptWitness).toBeUndefined();
    // The buyer input (1) is FINALISED, not merely partially signed: ord's
    // `wallet offer accept` rejects a non-finalised buyer input (and any input
    // that carries a sighashType), so the SDK finalises the buyer input. A
    // finalised P2WPKH input carries a [signature, pubkey] witness and no
    // partialSig.
    expect(tx.getInput(1).partialSig).toBeUndefined();
    expect(tx.getInput(1).finalScriptWitness?.length).toBe(2);
  });

  it('onPostToOrderbookClick fetches cats + calls bidsService.postBid with the assembled args', async () => {
    const { component, bidsService, ordApi } = await setupOrderbook({
      catsAtOutput: () => of([42]),
      onPost: () => of({
        id: 'uuid-x',
        network: 'mainnet',
        catTxid: CAT_TXID,
        catVout: 0,
        cats: [42],
        headlineCatNumber: 42,
        bidSats: PRICE,
        buyerOrdinalsAddress: TEST_ORDINALS_ADDRESS,
        buyerPaymentAddress: TEST_PAYMENT_ADDRESS,
        sellerPaymentAddress: SELLER_PAYMENT_ADDRESS,
        psbtBase64: 'cHNidP8BAP0Y',
        createdAt: '2026-07-22T10:00:00Z',
      }),
    });
    const catsSpy = jest.spyOn(ordApi, 'getCatsAtOutput');

    component.onPostToOrderbookClick();
    await flush();

    expect(catsSpy).toHaveBeenCalledWith(CAT_TXID, 0);
    expect(bidsService.postBid).toHaveBeenCalledTimes(1);
    expect((bidsService.postBid as jest.Mock).mock.calls[0]?.[0]).toEqual({
      catTxid: CAT_TXID,
      catVout: 0,
      cats: [42],
      headlineCatNumber: 42,
      bidSats: PRICE,
      buyerOrdinalsAddress: TEST_ORDINALS_ADDRESS,
      buyerPaymentAddress: TEST_PAYMENT_ADDRESS,
      sellerPaymentAddress: SELLER_PAYMENT_ADDRESS,
      // The exact bytes the wallet signed, not a re-encoding.
      psbtBase64: component.bidArtifact()!.base64,
    });
    expect(component.bidPublishState()).toBe('success');
    expect(component.bidPublishedRow()?.id).toBe('uuid-x');
  });

  it('surfaces cats-bundle-drift when the target catNumber is not in the fetched bundle', async () => {
    // ord reports [7, 100]: cat #42 (target headline) has moved off
    // this UTXO. postBid must NOT be called; UI shows drift error.
    const { component, bidsService } = await setupOrderbook({
      catsAtOutput: () => of([7, 100]),
    });

    component.onPostToOrderbookClick();
    await flush();

    expect(bidsService.postBid).not.toHaveBeenCalled();
    expect(component.bidPublishState()).toBe('error');
    expect(component.bidPublishError()?.code).toBe('cats-bundle-drift');
  });

  it('surfaces cat-not-found when cat21-ord does not know the outpoint (null)', async () => {
    // getCatsAtOutput emits null for a 404: the UTXO is spent or not
    // indexed yet. Same code the backend answers for it; nothing is posted.
    const { component, bidsService } = await setupOrderbook({
      catsAtOutput: () => of(null),
    });

    component.onPostToOrderbookClick();
    await flush();

    expect(bidsService.postBid).not.toHaveBeenCalled();
    expect(component.bidPublishState()).toBe('error');
    expect(component.bidPublishError()).toEqual({
      code: 'cat-not-found',
      detail: expect.stringContaining(`${CAT_TXID}:0`),
    });
  });

  it('surfaces backend errors from postBid (e.g. cats-bundle-drift server-side) via bidPublishError', async () => {
    const { component } = await setupOrderbook({
      catsAtOutput: () => of([42]),
      onPost: () => throwError(() => ({ code: 'cats-bundle-drift', detail: 'live [42, 99]' } as never)),
    });

    component.onPostToOrderbookClick();
    await flush();

    expect(component.bidPublishState()).toBe('error');
    expect(component.bidPublishError()?.code).toBe('cats-bundle-drift');
  });

  it('surfaces ord fetch failures via ord-lookup-failed', async () => {
    const { component, bidsService } = await setupOrderbook({
      catsAtOutput: () => throwError(() => new Error('boom')),
    });

    component.onPostToOrderbookClick();
    await flush();

    expect(bidsService.postBid).not.toHaveBeenCalled();
    expect(component.bidPublishState()).toBe('error');
    expect(component.bidPublishError()?.code).toBe('ord-lookup-failed');
  });

  it('onResetClick clears the bid publish state so the same PlaceBid instance can post again', async () => {
    const { component } = await setupOrderbook({
      catsAtOutput: () => of([42]),
      onPost: () => of({} as PersistedCat21Bid),
    });
    component.onPostToOrderbookClick();
    await flush();
    expect(component.bidPublishState()).toBe('success');

    component.onResetClick();
    expect(component.bidPublishState()).toBe('idle');
    expect(component.bidPublishError()).toBeNull();
    expect(component.bidPublishedRow()).toBeNull();
    expect(component.bidArtifact()).toBeNull();
  });
});

describe('PlaceBid: bid accounting is preserve-V (never 546) + expert-required funding', () => {

  it('sellerReceivesSats = price + the cat\'s REAL value (9000), never price + 546', async () => {
    const { component, orchestrator, fixture } = await mount();
    // A cat riding a 9000-sat UTXO, the exact non-546 case a 546-hardcode
    // would hide. ord routes `priceSats + sellerInput.value` to the seller's
    // payment output, so the seller receives price + V, not price + 546.
    orchestrator.setTargetCat(target({ value: 9_000 }));
    component.onPriceSatsChange(String(100_000));
    fixture.detectChanges();
    expect(component.sellerReceivesSats()).toEqual({ totalSats: 109_000, bidSats: 100_000, catSats: 9_000 });
  });

  it('sellerReceivesSats is null until BOTH price and the cat lookup resolve', async () => {
    const { component, orchestrator, fixture } = await mount();
    expect(component.sellerReceivesSats()).toBeNull();
    orchestrator.setTargetCat(target({ value: 9_000 }));
    fixture.detectChanges();
    expect(component.sellerReceivesSats()).toBeNull(); // price still missing
    component.onPriceSatsChange(String(50_000));
    fixture.detectChanges();
    expect(component.sellerReceivesSats()).toEqual({ totalSats: 59_000, bidSats: 50_000, catSats: 9_000 });
  });

  it('buyerFundingExpertRequired is false while the verdict is still open (scanning)', async () => {
    const { component, connect } = await mount();
    // Coins are loaded but no bid inputs yet: the SDK has nothing to
    // price, so its recommendation stays 'scanning'.
    await connect();
    expect(component.buyerFundingRecommendation().status).toBe('scanning');
    expect(component.buyerFundingExpertRequired()).toBe(false);
  });

  it('buyerFundingExpertRequired is false when a clean coin covers (auto)', async () => {
    const { component, connect, fillBid } = await mount();
    await connect();
    await fillBid();
    expect(component.buyerFundingRecommendation().status).toBe('auto');
    expect(component.buyerFundingExpertRequired()).toBe(false);
  });

  it('buyerFundingExpertRequired is true when only an asset coin covers on a one-address wallet', async () => {
    const coin = fundingCoin(100_000, 0x51);
    const ports = fakePorts([coin], target().catNumber);
    ports.setVerdict(`${coin.txid}:${coin.vout}`, assetsVerdict({ inscriptionIds: [`${'e'.repeat(64)}i0`] }));
    const { component, connect, fillBid } = await mount({ ports });
    await connect(oneAddressTestWallet());
    await fillBid();
    expect(component.buyerFundingRecommendation().status).toBe('expert-required');
    expect(component.buyerFundingExpertRequired()).toBe(true);
    // No coin is chosen for the user, so the bid cannot be built.
    expect(component.simulation()).toBeNull();
    expect(component.canCreateBid()).toBe(false);
  });
});

describe('PlaceBid: the price before a wallet is connected', () => {
  // SEAM TEST, load-bearing: the page hands the SDK's pre-connect estimate the
  // looked-up cat's REAL coin value. A 546 default would quote a cat on a
  // bigger coin too low, so the 9 000-sat cat pins that the value travels.
  it('quotes the SDK estimate for the price and the cat\'s real coin, marked as an estimate, before connecting', async () => {
    const { component, orchestrator, until } = await mount();
    orchestrator.setTargetCat(target({ value: 9_000 }));
    component.onPriceSatsChange(String(PRICE));
    orchestrator.setFeeRate(FEE_RATE);
    await until(() => component.preConnectCost() !== null, 'pre-connect cost');

    const est = estimateMakeBidBeforeConnect({ feeRatePerVbyte: FEE_RATE, network: Network.Mainnet, priceSats: PRICE, catValueSats: 9_000 });
    expect(component.preConnectCost()).toEqual({
      totalSats: PRICE + 9_000 + est.networkFeeSats,
      vsize: est.vsize,
      rows: [
        { label: LEDGER_LABELS.price, sats: PRICE },
        { label: 'Sats that come with the cat', sats: 9_000 },
        { label: LEDGER_LABELS.networkFee, sats: est.networkFeeSats, vsize: est.vsize },
      ],
    });
    expect(component.bidCost()).toBeNull();
  });

  it('shows no estimate until the price is known', async () => {
    const { component, orchestrator, fixture } = await mount();
    orchestrator.setTargetCat(target());
    orchestrator.setFeeRate(FEE_RATE);
    fixture.detectChanges();
    expect(component.priceSats()).toBeNull();
    expect(component.preConnectCost()).toBeNull();
  });

  it('drops the estimate once a wallet is connected: the person\'s own coin prices the bid', async () => {
    const { component, orchestrator, until, connect } = await mount();
    orchestrator.setTargetCat(target());
    component.onPriceSatsChange(String(PRICE));
    orchestrator.setFeeRate(FEE_RATE);
    await until(() => component.preConnectCost() !== null, 'pre-connect cost');
    await connect();
    expect(component.preConnectCost()).toBeNull();
  });
});

describe('PlaceBid: the bid names the seller coin', () => {
  it('a coin without the cat that was looked up: the page says so and builds no bid', async () => {
    const { component, connect, fillBid, until } = await mount({ ports: fakePorts([fundingCoin(100_000, 0x64)], 43) });
    await connect();
    await fillBid();
    await until(() => component.catUtxoContent() !== null, 'the coin read');
    expect(component.fieldProblem()?.replace(/\u00a0/g, ' ')).toBe('Cat #42 is not on the coin we found. Look it up again.');
    expect(component.canCreateBid()).toBe(false);
  });

  it('a coin with a second cat away from offset 0 is refused with the SDK sentence; the list stays, led as "this coin"', async () => {
    const ports = fakePorts([fundingCoin(100_000, 0x61)], target().catNumber);
    const outpoint = `${CAT_TXID}:0`;
    ports.setCatUtxo({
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
    const { component, orchestrator, connect, until } = await mount({ ports });
    await connect();
    orchestrator.setTargetCat(target());
    component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    component.onPriceSatsChange(String(PRICE));
    orchestrator.setFeeRate(FEE_RATE);
    await until(() => orchestrator.getSnapshot().failureCode === 'cat-utxo-refused', 'refused');

    expect(orchestrator.getSnapshot().expectedCatIds).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    expect(orchestrator.getSnapshot().expectedInscriptionIds).toEqual([]);
    expect(component.userMessage()).toBe(keepNumbersOnOneLine('Cat #7 does not sit on the first sat of this coin. A coin like this cannot be traded for now.'));
    expect(component.catUtxoContent()?.assets.map((a) => a.number)).toEqual([42, 7]);
    expect(component.satAssetsLead()).toBe('On this coin:');
    expect(component.canCreateBid()).toBe(false);
  });

  it('a refusal that counts twelve inscriptions hands the page their list', async () => {
    const ports = fakePorts([fundingCoin(100_000, 0x63)], target().catNumber);
    const outpoint = `${CAT_TXID}:0`;
    ports.setCatUtxo({
      ...oneCatUtxo(outpoint, 42),
      assets: [...oneCatUtxo(outpoint, 42).assets, ...inscriptionIds(12).map((inscriptionId) => ({ kind: 'inscription' as const, inscriptionId, number: 7, satpoint: `${outpoint}:100`, sat: null }))],
    });
    const { component, orchestrator, connect, until } = await mount({ ports });
    await connect();
    orchestrator.setTargetCat(target());
    component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    component.onPriceSatsChange(String(PRICE));
    orchestrator.setFeeRate(FEE_RATE);
    await until(() => orchestrator.getSnapshot().failureCode === 'cat-utxo-refused', 'refused');
    expect(component.userMessage()).toContain(component.userMessageCounts()[0]?.label);
    expect(component.userMessageCounts().map((c) => c.items.map((i) => i.id))).toEqual([inscriptionIds(12)]);
  });

  // Seam to the SDK's spent-coin refusal (`outpoint-spent`): the page shows the
  // sentence, keeps the button off and promises nothing on the coin.
  it('a coin already spent: the SDK sentence, no bid, the list led as "this coin"', async () => {
    const ports = fakePorts([fundingCoin(100_000, 0x62)], target().catNumber);
    const outpoint = `${CAT_TXID}:0`;
    ports.setCatUtxo({
      ...oneCatUtxo(outpoint, 42),
      assets: [
        { kind: 'cat', catId: parseCatId('a'.repeat(64)), number: 42, satpoint: `${outpoint}:0`, sat: 1_000_000 },
        { kind: 'cat', catId: parseCatId('b'.repeat(64)), number: 7, satpoint: `${outpoint}:0`, sat: 1_000_000 },
      ],
      spent: true,
    });
    const { component, orchestrator, connect, until } = await mount({ ports });
    await connect();
    orchestrator.setTargetCat(target());
    component.onSellerPaymentAddressChange(SELLER_PAYMENT_ADDRESS);
    component.onPriceSatsChange(String(PRICE));
    orchestrator.setFeeRate(FEE_RATE);
    await until(() => orchestrator.getSnapshot().failureCode === 'outpoint-spent', 'refused as spent');

    expect(component.userMessage()).toBe("This cat's coin has already been spent, so no bid can be made on it. Load the cat again.");
    expect(component.catUtxoContent()?.assets.map((a) => a.number)).toEqual([42, 7]);
    expect(component.satAssetsLead()).toBe('On this coin:');
    expect(component.canCreateBid()).toBe(false);
  });

  it('a coin with only its cat is named and led as "this sat"', async () => {
    const { component, orchestrator, connect, fillBid } = await mount();
    await connect();
    await fillBid(target());
    expect(orchestrator.getSnapshot().expectedCatIds).toEqual(['a'.repeat(64)]);
    expect(orchestrator.getSnapshot().expectedInscriptionIds).toEqual([]);
    expect(component.satAssetsLead()).toBe('You would receive everything on this sat:');
    expect(component.canCreateBid()).toBe(true);
  });
});
