/**
 * @test-kind unit
 * Real:   AcceptBid component; the SDK Cat21AcceptBidOrchestrator (validates and signs for real);
 *         bid PSBTs built and buyer-signed by the SDK's buildSignedTestBid (ordpool-sdk/testing)
 * Faked:  orchestrator broadcast port -> jest.fn answering the txid of the tx it is handed (electrs POST /tx shape)
 *         window.Cat21Provider (the wallet API) -> installFakeCat21Provider, signing with the test wallet's keys
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         CatUtxoLookupService -> jest.fn() (hand-written; a sibling module)
 *         ActivatedRoute -> hand-written query params
 * Proves: the orchestrator's validation verdict surfaces as the human rejection, every SDK rejection reason has its
 *         own sentence, the URL prefills bid and cat outpoint, the wallet drives the expected cat and payout
 *         address, and accept signs input 0 and broadcasts
 */
import { oneCatUtxo, quietOpenSends } from '../../../testing/orchestrator-ports.fixtures';
import { jest, describe, it, expect, afterEach, beforeEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { of } from 'rxjs';

import { Cat21Holding, BroadcastOutcome, Cat21AcceptBidOrchestrator, CatOutpoint, CatUtxoContent, LEDGER_LABELS, Network, normalizeInscriptionId, parseCatId, WalletService, keepNumbersOnOneLine } from 'ordpool-sdk';
import {
  TEST_BID_BUYER_ORDINALS_ADDRESS,
  TEST_BID_BUYER_PAYMENT_ADDRESS,
  TestBidOptions,
  buildSignedTestBid,
} from 'ordpool-sdk/testing';

import { cat21Config } from '../../../shared/sdk-tokens';

import { txidOfHex } from '../../../testing/test-wallet.fixtures';
import { AcceptBid, rejectionToHuman } from './accept-bid';
import { CatUtxoLookupService } from '../../../shared/cat-utxo-lookup.service';
import { WalletServiceStub } from '../../../testing/wallet.fixtures';
import {
  TEST_ORDINALS_ADDRESS,
  TEST_ORDINALS_SCRIPT,
  TEST_PAYMENT_ADDRESS,
  CAT21_WALLET_USER_REJECTION,
  installFakeCat21Provider,
  testWallet,
} from '../../../testing/test-wallet.fixtures';

// Each test has a cat coin of its own: the SDK remembers for the whole file which coins were sent.
let coins = 0;
let CAT: { txid: string; vout: number; value: number };
const PRICE = 21_000;

/**
 * The seller's cat as it appears in their holdings lookup. The accept
 * flow only trusts a URL-supplied outpoint once it resolves to one of
 * these (audit A14), so every "seller can accept" fixture seeds it.
 */
let CAT_HOLDING: Cat21Holding;
beforeEach(() => {
  CAT = { txid: (++coins).toString(16).padStart(64, 'b'), vout: 1, value: 546 };
  CAT_HOLDING = { ...CAT, catNumber: 42, catId: parseCatId('c0'.repeat(32)) };
});

/**
 * A buyer-signed bid for the test wallet's cat: the test wallet is the
 * seller, so input 0 spends its ordinals script and output 1 pays its payment
 * address unless a case says otherwise.
 */
function buildBidPsbt(over: Partial<TestBidOptions> = {}): string {
  return buildSignedTestBid({
    sellerUtxo: CAT,
    sellerOrdinalsScript: TEST_ORDINALS_SCRIPT,
    priceSats: PRICE,
    sellerPaymentAddress: TEST_PAYMENT_ADDRESS,
    buyerFunding: [{ txid: coins.toString(16).padStart(64, 'e'), vout: 0, value: PRICE + (over.sellerUtxo ?? CAT).value + 50_000 }],
    ...over,
  }).base64;
}

class LookupStub {
  readonly getMyHoldingsImpl = jest.fn((_: string) => of([] as Cat21Holding[]));
  getMyHoldings = (a: string) => this.getMyHoldingsImpl(a);
  getTargetByNumber = jest.fn();
}

const routeStub = (queryParams: Record<string, string> = {}) => ({
  snapshot: { queryParams },
});

let provider: ReturnType<typeof installFakeCat21Provider> | null = null;

afterEach(() => {
  provider?.restore();
  provider = null;
});

async function setup(queryParams: Record<string, string> = {}, catUtxo?: (outpoint: string) => CatUtxoContent) {
  const broadcast = jest.fn(async (signedTxHex: string): Promise<BroadcastOutcome> =>
    ({ txid: txidOfHex(signedTxHex), channel: 'mempool' }));
  // The cat UTXO holds its cat alone; these specs are about the bid, not the cat UTXO check.
  const orchestrator = new Cat21AcceptBidOrchestrator({
    broadcast,
    txStatus: async () => 'missing',
    openSends: quietOpenSends(),
    network: Network.Mainnet,
    catUtxoContent: { inspectCatUtxo: async (outpoint: string) => (catUtxo ?? ((o) => oneCatUtxo(o, CAT_HOLDING.catNumber)))(outpoint) },
  });
  // Spies call through: the orchestrator keeps its real behaviour, the spec
  // only reads what the component asked of it.
  const spies = {
    setWallet: jest.spyOn(orchestrator, 'setWallet'),
    disableFloorGate: jest.spyOn(orchestrator, 'disableFloorGate'),
    setPastedBid: jest.spyOn(orchestrator, 'setPastedBid'),
    setExpectedCatUtxo: jest.spyOn(orchestrator, 'setExpectedCatUtxo'),
    setExpectedSellerPaymentAddress: jest.spyOn(orchestrator, 'setExpectedSellerPaymentAddress'),
    setFloorPriceSats: jest.spyOn(orchestrator, 'setFloorPriceSats'),
    acceptBid: jest.spyOn(orchestrator, 'acceptBid'),
    reset: jest.spyOn(orchestrator, 'reset'),
  };
  const walletService = new WalletServiceStub();
  const lookup = new LookupStub();

  await TestBed.configureTestingModule({
    imports: [AcceptBid],
    providers: [
      provideHttpClient(),
      { provide: Cat21AcceptBidOrchestrator, useValue: orchestrator },
      { provide: WalletService, useValue: walletService },
      { provide: CatUtxoLookupService, useValue: lookup },
      { provide: ActivatedRoute, useValue: routeStub(queryParams) },
      {
        provide: cat21Config,
        useValue: {
          ordApiUrl: 'http://test-ord/',
          cat21OrdApiUrl: 'http://test-cat21-ord/',
        },
      },
    ],
  })
    .overrideComponent(AcceptBid, { set: { template: '', imports: [] } })
    .compileComponents();

  const fixture = TestBed.createComponent(AcceptBid);
  fixture.componentRef.instance.ngOnInit();
  fixture.detectChanges();

  /** Let the component's effects run and the orchestrator settle. */
  async function settle(ticks = 5): Promise<void> {
    fixture.detectChanges();
    for (let i = 0; i < ticks; i++) await Promise.resolve();
    fixture.detectChanges();
  }

  return { fixture, component: fixture.componentInstance, orchestrator, spies, broadcast, walletService, lookup, settle };
}

/**
 * The seller's page with the wallet connected, the cat outpoint in the
 * URL, and the seller actually holding that cat (the A14 precondition:
 * a URL outpoint is only honoured once it resolves to a real holding).
 */
async function sellerReady(holdings: Cat21Holding[] = [CAT_HOLDING], catUtxo?: (outpoint: string) => CatUtxoContent) {
  const ctx = await setup({ catTxid: CAT.txid, catVout: String(CAT.vout) }, catUtxo);
  ctx.lookup.getMyHoldingsImpl.mockReturnValue(of(holdings));
  ctx.walletService.connectedWalletSubject.next(testWallet());
  await ctx.settle();
  return ctx;
}

describe('AcceptBid: the orchestrator verdict surfaces to the UI', () => {

  it('humanRejection is null when no validation has run', async () => {
    const { component } = await setup();
    expect(component.humanRejection()).toBeNull();
  });

  it('payment-output-wrong-address (the regression class we care about) → specific human string + canAccept stays false', async () => {
    const { component, settle } = await sellerReady();
    // The buyer's bid pays the seller's price to the buyer's own address.
    component.onPasteChange(buildBidPsbt({ sellerPaymentAddress: TEST_BID_BUYER_PAYMENT_ADDRESS }));
    await settle();

    expect(component.humanRejection()).toBe(
      'The seller-payment output is going to a different address than expected. ' +
        `expected ${TEST_PAYMENT_ADDRESS}, got ${TEST_BID_BUYER_PAYMENT_ADDRESS}`,
    );
    expect(component.state()).toBe('invalid');
    expect(component.canAccept()).toBe(false);
  });

  it('a bid for another cat surfaces as missing-seller-input', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt({ sellerUtxo: { ...CAT, txid: 'c'.repeat(64) } }));
    await settle();

    expect(component.humanRejection()).toBe(`The bid's input 0 doesn't reference your cat. got ${'c'.repeat(64)}:${CAT.vout}`);
    expect(component.canAccept()).toBe(false);
  });

  it('a paste that is not a PSBT surfaces as malformed-bid-psbt', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange('definitely not a psbt');
    await settle();

    expect(component.humanRejection()).toMatch(/^The bid isn't a valid PSBT \(bad magic bytes, parse failure, or no inputs\)\. \S/);
    expect(component.canAccept()).toBe(false);
  });

  it('an invalid bid is explained once: the rejection box, no second error line', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange('definitely not a psbt');
    await settle();

    // The orchestrator carries the parse failure in errorMessage too; the box
    // already shows it, so the line under the form stays empty.
    expect(component.errorMessage()).toMatch(/\S/);
    expect(component.humanRejection()).toMatch(/^The bid isn't a valid PSBT/);
    expect(component.errorLine()).toBeNull();
  });

  it('an error outside an invalid bid still reaches the error line', async () => {
    provider = installFakeCat21Provider();
    const { component, broadcast, settle } = await sellerReady();
    // What electrs answers when Core v30.2 refuses on fee.
    broadcast.mockRejectedValueOnce(
      new Error('sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met, 100 < 141"}'),
    );
    component.onPasteChange(buildBidPsbt());
    await settle();

    await component.onAcceptClick();
    await settle();

    expect(component.state()).toBe('error');
    // The SDK's plain sentence, never the node's raw text.
    expect(component.errorLine()?.text).toBe(
      'The fee rate is below what Bitcoin nodes accept right now. Nothing was sent. Raise the fee rate and try again.',
    );
    expect(component.errorMessage()).toContain('min relay fee not met');
  });

  it('a valid bid for the seller\'s cat → no rejection, canAccept true', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt());
    await settle();

    expect(component.validationResult()).toEqual({
      ok: true, pricePaidSats: PRICE, postageSats: CAT.value, sellerInputValueSats: CAT.value,
      // The bid's buyer side, named by the SDK so a policy can check who it pays.
      buyerAddresses: [TEST_BID_BUYER_ORDINALS_ADDRESS, TEST_BID_BUYER_PAYMENT_ADDRESS],
    });
    expect(component.humanRejection()).toBeNull();
    expect(component.state()).toBe('parsed');
    expect(component.canAccept()).toBe(true);
  });

  it('A6: proceedsSats is the net price, NOT price + postage (the headline figure the seller reads)', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt());
    await settle();

    // The cat's own UTXO value (postage) returns in the payment output
    // but is the cat's sats passing through, not income. The headline
    // must show the price alone, never price + postage.
    expect(component.proceedsSats()).toBe(PRICE);
    expect(component.proceedsSats()).not.toBe(PRICE + CAT.value);
    // The cost line's headline and the button say the same net price; the
    // cat's own sats appear only in Details.
    expect(component.acceptProceeds()?.totalSats).toBe(PRICE);
    expect(component.acceptProceeds()?.rows.map((r) => r.sats)).toEqual([PRICE, CAT.value]);
    // SEAM TEST, load-bearing: the seller's rows carry the SDK's labels.
    expect(component.acceptProceeds()?.rows.map((r) => r.label)).toEqual([LEDGER_LABELS.price, LEDGER_LABELS.catSatsBack]);
  });

  it('"Cat\u2019s sats back to you" is the seller coin\'s value, not output 0: a 400-sat output 0 against a 546-sat coin shows 546', async () => {
    const { component, settle } = await sellerReady();
    // Output 0 only has to clear the buyer's dust floor; output 1 still pays price + the seller coin's 546.
    component.onPasteChange(buildBidPsbt({
      outputs: [
        { address: TEST_BID_BUYER_ORDINALS_ADDRESS, amount: 400 },
        { address: TEST_PAYMENT_ADDRESS, amount: PRICE + CAT.value },
        { address: TEST_BID_BUYER_PAYMENT_ADDRESS, amount: 40_000 },
      ],
    }));
    await settle();

    expect(component.validationResult()).toMatchObject({ ok: true, postageSats: 400, sellerInputValueSats: 546 });
    expect(component.acceptProceeds()).toEqual({
      totalSats: PRICE,
      rows: [
        { label: LEDGER_LABELS.price, sats: PRICE },
        { label: LEDGER_LABELS.catSatsBack, sats: 546, back: true },
      ],
    });
  });

  it('A6: proceedsSats stays net price when the cat sits on a LARGE UTXO (overstatement would be visible)', async () => {
    // A 30 000-sat cat: the old "price + postage" headline overstated
    // proceeds by 30 000 sat. Prove the figure is price alone regardless
    // of the cat UTXO size.
    const bigCat = { txid: CAT.txid, vout: CAT.vout, value: 30_000 };
    const { component, settle } = await sellerReady([{ ...CAT_HOLDING, value: bigCat.value }], (o) => oneCatUtxo(o, CAT_HOLDING.catNumber, bigCat.value));
    component.onPasteChange(buildBidPsbt({ sellerUtxo: bigCat }));
    await settle();

    expect(component.validationResult()).toEqual({
      ok: true, pricePaidSats: PRICE, postageSats: bigCat.value, sellerInputValueSats: bigCat.value,
      // The bid's buyer side, named by the SDK so a policy can check who it pays.
      buyerAddresses: [TEST_BID_BUYER_ORDINALS_ADDRESS, TEST_BID_BUYER_PAYMENT_ADDRESS],
    });
    expect(component.proceedsSats()).toBe(PRICE);
  });
});

/**
 * The seller sells the cat's whole sat. The SDK reads the cat UTXO through
 * `catUtxoContent` and lets the accept through when every cat and inscription
 * on it shares the cat's satpoint, the way ord's `offer accept` decides it; the
 * page names all of them before the seller signs. An asset on another sat is
 * refused, and the refusal names it. Shapes: `inspectCatUtxoViaOrd`'s answer.
 */
describe('AcceptBid: everything on the cat\'s sat is sold together', () => {
  const onSat = (outpoint: string, offset: number) => `${outpoint}:${offset}`;
  const sameSat = (outpoint: string): CatUtxoContent => ({
    indexed: true,
    spent: false,
    valueSats: 546,
    assets: [
      { kind: 'cat', catId: parseCatId('a'.repeat(64)), number: 42, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
      { kind: 'cat', catId: parseCatId('b'.repeat(64)), number: 4242, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
      { kind: 'inscription', inscriptionId: normalizeInscriptionId(`${'c'.repeat(64)}i0`), number: 7, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
    ],
    runeNames: [],
    rareSats: [],
    moreRareSats: false,
  });
  const otherSat = (outpoint: string): CatUtxoContent => ({
    indexed: true,
    spent: false,
    valueSats: 546,
    assets: [
      { kind: 'cat', catId: parseCatId('a'.repeat(64)), number: 42, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
      { kind: 'inscription', inscriptionId: normalizeInscriptionId(`${'c'.repeat(64)}i0`), number: 7, satpoint: onSat(outpoint, 1), sat: 1_000_001 },
    ],
    runeNames: [],
    rareSats: [],
    moreRareSats: false,
  });

  it('a sat with two cats and an inscription: the accept goes through and the page holds all three', async () => {
    const { component, settle } = await sellerReady([CAT_HOLDING], sameSat);
    component.onPasteChange(buildBidPsbt());
    await settle();

    expect(component.canAccept()).toBe(true);
    expect(component.catUtxoContent()?.assets.map((a) => a.number)).toEqual([42, 4242, 7]);
    expect(component.satAssetsLead()).toBe('You sell everything on this sat:');
  });

  it('an inscription on another sat of the cat UTXO: the accept is refused and the refusal names it', async () => {
    const { component, settle } = await sellerReady([CAT_HOLDING], otherSat);
    component.onPasteChange(buildBidPsbt());
    await settle();

    expect(component.canAccept()).toBe(false);
    expect(component.errorLine()?.text).toContain('Inscription cccccccc…cccccci0');
  });

  it('an item away from offset 0 is refused before the click as offset-not-zero, with the sentence that names it', async () => {
    const { component, orchestrator, settle } = await sellerReady([CAT_HOLDING], otherSat);
    component.onPasteChange(buildBidPsbt());
    await settle();

    expect(orchestrator.getSnapshot().acceptRefusal?.reason).toBe('offset-not-zero');
    expect(component.state()).toBe('parsed');
    // The list stays, but not as "this sat": the coin carries something on another one.
    expect(component.satAssetsLead()).toBe('On this coin:');
    expect(component.errorLine()?.text).toBe(keepNumbersOnOneLine(`Inscription cccccccc…cccccci0 does not sit on the first sat of this coin. A coin like this cannot be traded for now.`));
  });

  it('names every item on the coin once: a lockTime-21 reveal is named in both lists, as a cat and as an inscription', async () => {
    // One transaction mints the cat and reveals the inscription: the cat's id
    // is the txid, the inscription's id is ord's `<txid>i0`.
    const revealTxid = 'a'.repeat(64);
    const revealTwice = (outpoint: string): CatUtxoContent => ({
      indexed: true,
      spent: false,
      valueSats: 546,
      assets: [
        { kind: 'cat', catId: parseCatId(revealTxid), number: 42, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
        { kind: 'inscription', inscriptionId: normalizeInscriptionId(`${revealTxid}i0`), number: 9, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
        { kind: 'cat', catId: parseCatId('b'.repeat(64)), number: 4242, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
      ],
      runeNames: [],
      runeBalances: null,
      rareSats: [],
      moreRareSats: false,
    });
    const { component, orchestrator, settle } = await sellerReady([CAT_HOLDING], revealTwice);
    component.onPasteChange(buildBidPsbt());
    await settle();

    expect(orchestrator.getSnapshot().expectedCatIds).toEqual([revealTxid, 'b'.repeat(64)]);
    expect(orchestrator.getSnapshot().expectedInscriptionIds).toEqual([`${revealTxid}i0`]);
    expect(orchestrator.getSnapshot().acceptRefusal).toBeNull();
    expect(component.canAccept()).toBe(true);
  });
});

describe('rejectionToHuman: one sentence per SDK rejection reason', () => {

  const REJECTION_CASES: Array<[string, string]> = [
    ['malformed-bid-psbt', "The bid isn't a valid PSBT (bad magic bytes, parse failure, or no inputs)."],
    ['missing-seller-input', "The bid's input 0 doesn't reference your cat."],
    // wrong-postage does not pin 546: ord preserves the cat's real UTXO
    // value on output 0, so the only invariant is the dust floor.
    ['wrong-postage', 'The cat output value is below the dust floor.'],
    ['wrong-price', 'The seller-payment output is below your floor price.'],
    ['wrong-price-exact', "The bid's price doesn't exactly match the expected amount."],
    ['wrong-seller-input-value', "The bid's declared seller-input value doesn't match your cat's on-chain value."],
    ['sighash-not-all', 'The bid commits with a sighash other than SIGHASH_ALL, so it is not accepted.'],
    ['sighash-flag-byte-not-all', 'A signature in the bid uses a sighash flag byte other than SIGHASH_ALL (0x01).'],
    ['buyer-input-unsigned', "The buyer hasn't signed all their funding inputs yet."],
    ['missing-seller-payment-output', "The bid's payment output is missing."],
    ['payment-output-wrong-address', 'The seller-payment output is going to a different address than expected.'],
    ['cat-output-not-spendable', 'The cat output has no valid address, so it would be unspendable.'],
    ['cat-output-wrong-address', "The cat output is going to a different address than the buyer's receive address."],
    ['change-output-wrong-address', "The buyer's change output is going to an unexpected address."],
    ['duplicate-input', 'The bid spends the same coin twice, so no block can include it.'],
    ['inputs-below-outputs', 'The bid pays out more than its coins hold, so no block can include it.'],
    ['fee-below-minimum', "The bid's network fee is below the minimum that nodes accept. Ask the buyer for a new bid with a higher fee."],
    ['seller-input-signed', "The bid already carries a signature on your cat's input. A bid must leave that input for you to sign."],
  ];

  it.each(REJECTION_CASES)('rejection reason %s maps to the expected human string', (reason, expected) => {
    expect(rejectionToHuman(reason as never, '')).toBe(expected.trim());
  });

  it('appends the SDK detail after the sentence', () => {
    expect(rejectionToHuman('wrong-price', '20000 < 21000')).toBe('The seller-payment output is below your floor price. 20000 < 21000');
  });

  it('unknown rejection reason falls through to a generic "Rejected: …" message', () => {
    // Deliberately not one of the branched reasons; the default branch catches it.
    const msg = rejectionToHuman('some-future-reason' as never, 'why');
    expect(msg).toBe('Rejected: some-future-reason why');
  });
});

describe('AcceptBid: URL prefill via ?bid=&catTxid=&catVout=', () => {

  it('URL supplies bid + catOutpoint → bid is pasted, but expectedCatUtxo stays null until a held cat confirms it (A14)', async () => {
    const bid = buildBidPsbt();
    const { component, spies, orchestrator } = await setup({
      bid,
      catTxid: CAT.txid,
      catVout: String(CAT.vout),
    });
    // urlCatOutpoint is populated from the URL (raw, untrusted) ...
    expect(component.urlCatOutpoint()).toEqual({ txid: CAT.txid, vout: CAT.vout });
    expect(spies.setPastedBid).toHaveBeenCalledWith(bid);
    expect(orchestrator.getSnapshot().pastedBid).toBe(bid);
    // ... but with no wallet connected there are no holdings, so the URL
    // outpoint resolves to no cat and the expected cat is NOT set from
    // the link alone.
    expect(component.urlCatHolding()).toBeNull();
    expect(orchestrator.getSnapshot().expectedCatUtxo).toBeNull();
  });

  it('URL missing catTxid → urlCatOutpoint stays null; orchestrator gets pasted bid only', async () => {
    const { component, spies, orchestrator } = await setup({ bid: 'cHNidP8BAA==' });
    expect(component.urlCatOutpoint()).toBeNull();
    expect(spies.setPastedBid).toHaveBeenCalledWith('cHNidP8BAA==');
    expect(orchestrator.getSnapshot().expectedCatUtxo).toBeNull();
  });

  it('no URL params → orchestrator receives nothing at init; state stays idle', async () => {
    const { component, spies } = await setup();
    expect(component.urlCatOutpoint()).toBeNull();
    expect(spies.setPastedBid).not.toHaveBeenCalled();
    expect(component.state()).toBe('idle');
  });

  it('a bid from the link: its PSBT text is folded away as "show", not offered as the paste fallback', async () => {
    const { component } = await setup({ bid: '  cHNidP8BAA==  ' });
    expect(component.bidFromLink()).toBe(true);
    expect(component.pasteOpen()).toBe(false);
  });

  it('no bid: the paste field is the folded fallback; it opens once something is pasted, and is no link bid', async () => {
    const { component } = await setup();
    expect(component.bidFromLink()).toBe(false);
    expect(component.pasteOpen()).toBe(false);
    component.onPasteChange('cHNidP8BAA==');
    expect(component.bidFromLink()).toBe(false);
    expect(component.pasteOpen()).toBe(true);
  });

  it('a link bid replaced by a pasted one counts as pasted', async () => {
    const { component } = await setup({ bid: 'cHNidP8BAA==' });
    component.onPasteChange('cHNidP8BAQ==');
    expect(component.bidFromLink()).toBe(false);
    expect(component.pasteOpen()).toBe(true);
  });

  it('disableFloorGate is called on init (opts out of the SDK safety-net): the floor is 0', async () => {
    const { spies, component } = await setup();
    expect(spies.disableFloorGate).toHaveBeenCalled();
    expect(component.floorPriceSats()).toBe(0);
  });
});

describe('AcceptBid: wallet-driven picker/payment wiring', () => {

  it('when a wallet connects holding the URL cat, the orchestrator receives BOTH the outpoint AND the seller-payment address', async () => {
    const { spies, orchestrator, walletService, lookup, settle } = await setup({
      catTxid: CAT.txid,
      catVout: String(CAT.vout),
    });
    lookup.getMyHoldingsImpl.mockReturnValue(of([CAT_HOLDING]));
    walletService.connectedWalletSubject.next(testWallet());
    await settle();

    expect(spies.setExpectedCatUtxo).toHaveBeenCalledWith({ txid: CAT.txid, vout: CAT.vout });
    // CRITICAL: the seller-payment address the seller expects comes
    // from wallet.paymentAddress, NOT from any lookup or from the
    // wallet.ordinalsAddress. This is the symmetric guarantee to the
    // buyer-side place-bid fix.
    expect(spies.setExpectedSellerPaymentAddress).toHaveBeenCalledWith(TEST_PAYMENT_ADDRESS);
    expect(spies.setExpectedSellerPaymentAddress).not.toHaveBeenCalledWith(TEST_ORDINALS_ADDRESS);
    expect(orchestrator.getSnapshot().expectedSellerPaymentAddress).toBe(TEST_PAYMENT_ADDRESS);
  });

  it('the connected wallet reaches the orchestrator as the seller identity (ordinals key signs input 0)', async () => {
    const { spies, walletService, settle } = await setup();
    const w = testWallet();
    walletService.connectedWalletSubject.next(w);
    await settle();
    expect(spies.setWallet).toHaveBeenLastCalledWith({
      type: w.type,
      ordinalsAddress: w.ordinalsAddress,
      ordinalsPublicKey: w.ordinalsPublicKey,
      paymentAddress: w.paymentAddress,
    });
  });

  it('picker selection overrides urlCatOutpoint when both are present', async () => {
    const { component, spies, orchestrator, walletService, lookup, settle } = await setup({
      catTxid: CAT.txid,
      catVout: '0',
    });
    const holding: Cat21Holding = {
      catNumber: 999,
      catId: parseCatId('99'.repeat(32)),
      txid: 'c'.repeat(64),
      vout: 2,
      value: 546,
    } as Cat21Holding;
    lookup.getMyHoldingsImpl.mockReturnValue(of([holding]));
    walletService.connectedWalletSubject.next(testWallet());
    await settle(8);

    component.onCatPick('99'.repeat(32));
    await settle();

    // Picker selection wins over urlCatOutpoint. Look for the picker
    // call anywhere in the history (not just the last one, the effect
    // may have re-run when the wallet connected first).
    const pickerCall = spies.setExpectedCatUtxo.mock.calls.find(
      (c) => (c[0] as CatOutpoint | null)?.txid === 'c'.repeat(64),
    );
    expect(pickerCall?.[0]).toEqual({ txid: 'c'.repeat(64), vout: 2 });
    expect(orchestrator.getSnapshot().expectedCatUtxo).toEqual({ txid: 'c'.repeat(64), vout: 2 });
  });
});

describe('AcceptBid: A14: the URL cat outpoint is trusted only when the seller holds it', () => {

  it('URL outpoint IS a holding → urlCatHolding resolves and drives the expected cat', async () => {
    const { component, orchestrator, walletService, lookup, settle } = await setup({
      catTxid: CAT.txid,
      catVout: String(CAT.vout),
    });
    lookup.getMyHoldingsImpl.mockReturnValue(of([CAT_HOLDING]));
    walletService.connectedWalletSubject.next(testWallet());
    await settle();

    expect(component.urlCatHolding()).toEqual(CAT_HOLDING);
    expect(orchestrator.getSnapshot().expectedCatUtxo).toEqual({ txid: CAT.txid, vout: CAT.vout });
    // The list shows the cat in use, not "Choose a cat".
    expect(component.catPickValue()).toBe(CAT_HOLDING.catId);
  });

  it('URL outpoint is NOT a holding → urlCatHolding is null, the expected cat is never set from the link', async () => {
    // Wallet holds a DIFFERENT cat than the one the buyer's link names.
    const otherCat: Cat21Holding = {
      txid: 'd'.repeat(64), vout: 0, value: 546, catNumber: 7, catId: parseCatId('07'.repeat(32)),
    };
    const { component, orchestrator, walletService, lookup, settle } = await setup({
      catTxid: CAT.txid,
      catVout: String(CAT.vout),
    });
    lookup.getMyHoldingsImpl.mockReturnValue(of([otherCat]));
    walletService.connectedWalletSubject.next(testWallet());
    await settle();

    expect(component.urlCatOutpoint()).toEqual({ txid: CAT.txid, vout: CAT.vout });
    expect(component.urlCatHolding()).toBeNull();
    expect(orchestrator.getSnapshot().expectedCatUtxo).toBeNull();
  });

  it('a buyer-forged link (outpoint the seller does not hold) + a matching bid cannot reach a valid accept', async () => {
    // The link and the bid both name CAT, the wallet is connected (so the
    // seller-payment address IS set), but the seller holds no cats (empty
    // holdings, the LookupStub default). Without a verified holding the
    // expected cat is never set, so the validator never runs: the bid
    // cannot be accepted even though it is structurally fine for CAT.
    const { component, walletService, settle } = await setup({ catTxid: CAT.txid, catVout: String(CAT.vout) });
    walletService.connectedWalletSubject.next(testWallet());
    await settle();

    component.onPasteChange(buildBidPsbt());
    await settle();

    expect(component.urlCatHolding()).toBeNull();
    expect(component.canAccept()).toBe(false);
    expect(component.state()).toBe('idle');
  });
});

describe('AcceptBid: form actions', () => {

  it('onPasteChange forwards to orchestrator', async () => {
    const { component, spies } = await setup();
    component.onPasteChange('cHNidP8BAA==');
    expect(spies.setPastedBid).toHaveBeenCalledWith('cHNidP8BAA==');
  });

  it('onFloorPriceChange with empty string → orchestrator floor=0 (accept any positive bid)', async () => {
    const { component, spies } = await setup();
    component.onFloorPriceChange('   ');
    expect(spies.setFloorPriceSats).toHaveBeenCalledWith(0);
    expect(component.floorPriceSats()).toBe(0);
  });

  it('onFloorPriceChange with a positive integer → orchestrator floor=n', async () => {
    const { component, spies } = await setup();
    component.onFloorPriceChange('21000');
    expect(spies.setFloorPriceSats).toHaveBeenCalledWith(21_000);
    expect(component.floorPriceSats()).toBe(21_000);
  });

  it('a floor above the bid\'s price rejects it as wrong-price', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt());
    component.onFloorPriceChange(String(PRICE + 1));
    await settle();
    expect(component.humanRejection()).toBe(`The seller-payment output is below your floor price. ${PRICE} < ${PRICE + 1}`);
  });

  it('onFloorPriceChange with garbage → orchestrator not called (input parser rejects)', async () => {
    const { component, spies } = await setup();
    spies.setFloorPriceSats.mockClear();
    component.onFloorPriceChange('not-a-number');
    expect(spies.setFloorPriceSats).not.toHaveBeenCalled();
  });

  it.each(['21,000', '21.000', 'abc'])('the lowest price "%s" is not "no lowest price": the bid cannot be accepted until the field reads', async (typed) => {
    provider = installFakeCat21Provider();
    const { component, broadcast, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt());
    await settle();
    expect(component.canAccept()).toBe(true);
    component.onFloorPriceChange(typed);
    expect([component.canAccept(), component.floorError()]).toEqual([false, 'Enter whole sats without a comma or a point, for example 21\u00a0000.']);
    await component.onAcceptClick();
    expect(broadcast).not.toHaveBeenCalled();
    component.onFloorPriceChange('');
    expect([component.canAccept(), component.floorError()]).toEqual([true, null]);
  });

  it('a lowest price with grouping spaces is read whole', async () => {
    const { component } = await setup();
    component.onFloorPriceChange('21\u00a0000');
    expect(component.floorPriceSats()).toBe(21_000);
  });

  it('onFloorPriceChange with negative → orchestrator not called', async () => {
    const { component, spies } = await setup();
    spies.setFloorPriceSats.mockClear();
    component.onFloorPriceChange('-1');
    expect(spies.setFloorPriceSats).not.toHaveBeenCalled();
  });

  it('onAcceptClick has the wallet sign input 0 and broadcasts the finished transaction', async () => {
    provider = installFakeCat21Provider();
    const { component, spies, broadcast, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt());
    await settle();
    expect(component.canAccept()).toBe(true);

    await component.onAcceptClick();
    await settle();

    expect(spies.acceptBid).toHaveBeenCalledTimes(1);
    // The seller signs the cat input only; the buyer already signed theirs.
    expect(provider.requests.map((r) => r.signAtIndex)).toEqual([[0]]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    const txHex = broadcast.mock.calls[0]![0];
    expect(component.state()).toBe('success');
    expect(component.successTxId()).toBe(txidOfHex(txHex));
  });

  it('a wallet that refuses to sign leaves the bid unbroadcast and the error on the page', async () => {
    provider = installFakeCat21Provider();
    provider.rejectWith(CAT21_WALLET_USER_REJECTION);
    const { component, broadcast, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt());
    await settle();

    await component.onAcceptClick();
    await settle();

    expect(broadcast).not.toHaveBeenCalled();
    expect(component.state()).toBe('error');
    expect(component.errorMessage()).toBe('User rejected signing PSBT request');
  });

  it('onResetClick calls orchestrator.reset() + clears local state', async () => {
    const { component, spies, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt());
    component.onFloorPriceChange('50000');
    component.onCatPick('0f'.repeat(32));
    await settle();

    component.onResetClick();
    expect(spies.reset).toHaveBeenCalled();
    expect(component.pastedBid()).toBeNull();
    expect(component.selectedCatId()).toBeNull();
    expect(component.floorPriceInput()).toBe('');
  });
});

describe('AcceptBid: the bid\'s price before a wallet is connected', () => {
  // SEAM TEST, load-bearing: before connecting the page shows what the pasted
  // bid claims (the SDK's unverifiedPreview), laid out by the same proceeds
  // ledger the checked bid uses. A cat on a 30 000-sat coin pins that the
  // seller's coin value comes from the bid, not a 546 default.
  it('shows the claimed price and the cat\'s sats back before connecting, and no checked proceeds', async () => {
    const big = { ...CAT, value: 30_000 };
    const { component, settle } = await setup();
    component.onPasteChange(buildBidPsbt({ sellerUtxo: big }));
    await settle();

    expect(component.claimedProceeds()).toEqual({
      totalSats: PRICE,
      rows: [
        { label: LEDGER_LABELS.price, sats: PRICE },
        { label: LEDGER_LABELS.catSatsBack, sats: 30_000, back: true },
      ],
    });
    expect(component.acceptProceeds()).toBeNull();
  });

  it('shows nothing for a paste that is not a bid', async () => {
    const { component, settle } = await setup();
    component.onPasteChange('not a psbt');
    await settle();
    expect(component.claimedProceeds()).toBeNull();
  });

  it('hands over to the checked proceeds once the seller\'s wallet holding the cat connects', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildBidPsbt());
    await settle();
    expect(component.claimedProceeds()).toBeNull();
    expect(component.acceptProceeds()?.totalSats).toBe(PRICE);
  });
});
