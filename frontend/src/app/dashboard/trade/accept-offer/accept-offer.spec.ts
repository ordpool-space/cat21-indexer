/**
 * @test-kind unit
 * Real:   AcceptOffer component; the SDK Cat21AcceptOfferOrchestrator (validates and signs for real);
 *         buy-offer PSBTs built and buyer-signed by the SDK's buildSignedTestBuyOffer (ordpool-sdk/testing)
 * Faked:  orchestrator broadcast port -> jest.fn answering the txid of the tx it is handed (electrs POST /tx shape)
 *         window.Cat21Provider (the wallet API) -> installFakeCat21Provider, signing with the test wallet's keys
 *         WalletService -> WalletServiceStub (testing/wallet.fixtures)
 *         CatUtxoLookupService -> jest.fn() (hand-written; a sibling module)
 *         ActivatedRoute -> hand-written query params
 * Proves: the orchestrator's validation verdict surfaces as the human rejection, every SDK rejection reason has its
 *         own sentence, the URL prefills offer and cat outpoint, the wallet drives the expected cat and payout
 *         address, and accept signs input 0 and broadcasts
 */
import { oneCatUtxo } from '../../../testing/orchestrator-ports.fixtures';
import { jest, describe, it, expect, afterEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { of } from 'rxjs';

import {
  LEDGER_LABELS,
  BroadcastOutcome,
  Cat21AcceptOfferOrchestrator,
  CatOutpoint,
  Network,
  WalletService,
  CatUtxoContent,
} from 'ordpool-sdk';
import {
  TEST_OFFER_BUYER_ORDINALS_ADDRESS,
  TEST_OFFER_BUYER_PAYMENT_ADDRESS,
  TestBuyOfferOptions,
  buildSignedTestBuyOffer,
} from 'ordpool-sdk/testing';

import { cat21Config } from '../../../shared/sdk-tokens';

import { AcceptOffer, rejectionToHuman } from './accept-offer';
import { CatUtxoLookupService, MyCatHolding } from '../../../shared/cat-utxo-lookup.service';
import { WalletServiceStub } from '../../../testing/wallet.fixtures';
import {
  TEST_ORDINALS_ADDRESS,
  TEST_ORDINALS_SCRIPT,
  TEST_PAYMENT_ADDRESS,
  CAT21_WALLET_USER_REJECTION,
  installFakeCat21Provider,
  testWallet,
} from '../../../testing/test-wallet.fixtures';

const CAT_TXID = 'b'.repeat(64);
const CAT = { txid: CAT_TXID, vout: 1, value: 546 };
const PRICE = 21_000;

/**
 * The seller's cat as it appears in their holdings lookup. The accept
 * flow only trusts a URL-supplied outpoint once it resolves to one of
 * these (audit A14), so every "seller can accept" fixture seeds it.
 */
const CAT_HOLDING: MyCatHolding = {
  txid: CAT.txid,
  vout: CAT.vout,
  value: CAT.value,
  catNumber: 42,
  inscriptionId: 'inscription-cat-i0',
};

/**
 * A buyer-signed offer for the test wallet's cat: the test wallet is the
 * seller, so input 0 spends its ordinals script and output 1 pays its payment
 * address unless a case says otherwise.
 */
function buildOfferPsbt(over: Partial<TestBuyOfferOptions> = {}): string {
  return buildSignedTestBuyOffer({
    sellerUtxo: CAT,
    sellerOrdinalsScript: TEST_ORDINALS_SCRIPT,
    priceSats: PRICE,
    sellerPaymentAddress: TEST_PAYMENT_ADDRESS,
    ...over,
  }).base64;
}

class LookupStub {
  readonly getMyHoldingsImpl = jest.fn((_: string) => of([] as MyCatHolding[]));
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
    ({ txid: `txid-of-${signedTxHex.length}`, channel: 'mempool' }));
  // The cat UTXO holds its cat alone; these specs are about the offer, not the cat UTXO check.
  const orchestrator = new Cat21AcceptOfferOrchestrator({
    broadcast,
    network: Network.Mainnet,
    catUtxoContent: { inspectCatUtxo: async (outpoint: string) => (catUtxo ?? oneCatUtxo)(outpoint) },
  });
  // Spies call through: the orchestrator keeps its real behaviour, the spec
  // only reads what the component asked of it.
  const spies = {
    setWallet: jest.spyOn(orchestrator, 'setWallet'),
    disableFloorGate: jest.spyOn(orchestrator, 'disableFloorGate'),
    setPastedOffer: jest.spyOn(orchestrator, 'setPastedOffer'),
    setExpectedCatUtxo: jest.spyOn(orchestrator, 'setExpectedCatUtxo'),
    setExpectedSellerPaymentAddress: jest.spyOn(orchestrator, 'setExpectedSellerPaymentAddress'),
    setFloorPriceSats: jest.spyOn(orchestrator, 'setFloorPriceSats'),
    acceptOffer: jest.spyOn(orchestrator, 'acceptOffer'),
    reset: jest.spyOn(orchestrator, 'reset'),
  };
  const walletService = new WalletServiceStub();
  const lookup = new LookupStub();

  await TestBed.configureTestingModule({
    imports: [AcceptOffer],
    providers: [
      provideHttpClient(),
      { provide: Cat21AcceptOfferOrchestrator, useValue: orchestrator },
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
    .overrideComponent(AcceptOffer, { set: { template: '', imports: [] } })
    .compileComponents();

  const fixture = TestBed.createComponent(AcceptOffer);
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
async function sellerReady(holdings: MyCatHolding[] = [CAT_HOLDING], catUtxo?: (outpoint: string) => CatUtxoContent) {
  const ctx = await setup({ catTxid: CAT.txid, catVout: String(CAT.vout) }, catUtxo);
  ctx.lookup.getMyHoldingsImpl.mockReturnValue(of(holdings));
  ctx.walletService.connectedWalletSubject.next(testWallet());
  await ctx.settle();
  return ctx;
}

describe('AcceptOffer: the orchestrator verdict surfaces to the UI', () => {

  it('humanRejection is null when no validation has run', async () => {
    const { component } = await setup();
    expect(component.humanRejection()).toBeNull();
  });

  it('payment-output-wrong-address (the regression class we care about) → specific human string + canAccept stays false', async () => {
    const { component, settle } = await sellerReady();
    // The buyer's offer pays the seller's price to the buyer's own address.
    component.onPasteChange(buildOfferPsbt({ sellerPaymentAddress: TEST_OFFER_BUYER_PAYMENT_ADDRESS }));
    await settle();

    expect(component.humanRejection()).toBe(
      'The seller-payment output is going to a different address than expected. ' +
        `expected ${TEST_PAYMENT_ADDRESS}, got ${TEST_OFFER_BUYER_PAYMENT_ADDRESS}`,
    );
    expect(component.state()).toBe('invalid');
    expect(component.canAccept()).toBe(false);
  });

  it('an offer for another cat surfaces as missing-seller-input', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildOfferPsbt({ sellerUtxo: { ...CAT, txid: 'c'.repeat(64) } }));
    await settle();

    expect(component.humanRejection()).toBe(`The offer's input 0 doesn't reference your cat. got ${'c'.repeat(64)}:${CAT.vout}`);
    expect(component.canAccept()).toBe(false);
  });

  it('a paste that is not a PSBT surfaces as malformed-offer-psbt', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange('definitely not a psbt');
    await settle();

    expect(component.humanRejection()).toMatch(/^The offer isn't a valid PSBT \(bad magic bytes, parse failure, or no inputs\)\. \S/);
    expect(component.canAccept()).toBe(false);
  });

  it('an invalid offer is explained once: the rejection box, no second error line', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange('definitely not a psbt');
    await settle();

    // The orchestrator carries the parse failure in errorMessage too; the box
    // already shows it, so the line under the form stays empty.
    expect(component.errorMessage()).toMatch(/\S/);
    expect(component.humanRejection()).toMatch(/^The offer isn't a valid PSBT/);
    expect(component.errorLine()).toBeNull();
  });

  it('an error outside an invalid offer still reaches the error line', async () => {
    provider = installFakeCat21Provider();
    const { component, broadcast, settle } = await sellerReady();
    // What electrs answers when Core v30.2 refuses on fee.
    broadcast.mockRejectedValueOnce(
      new Error('sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met, 100 < 141"}'),
    );
    component.onPasteChange(buildOfferPsbt());
    await settle();

    await component.onAcceptClick();
    await settle();

    expect(component.state()).toBe('error');
    // The SDK's plain sentence, never the node's raw text.
    expect(component.errorLine()).toBe(
      'The fee rate is below what Bitcoin nodes accept right now. Nothing was sent. Raise the fee rate and try again.',
    );
    expect(component.errorMessage()).toContain('min relay fee not met');
  });

  it('a valid offer for the seller\'s cat → no rejection, canAccept true', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildOfferPsbt());
    await settle();

    expect(component.validationResult()).toEqual({
      ok: true, pricePaidSats: PRICE, postageSats: CAT.value, sellerInputValueSats: CAT.value,
      // The offer's buyer side, named by the SDK so a policy can check who it pays.
      buyerAddresses: [TEST_OFFER_BUYER_ORDINALS_ADDRESS, TEST_OFFER_BUYER_PAYMENT_ADDRESS],
    });
    expect(component.humanRejection()).toBeNull();
    expect(component.state()).toBe('parsed');
    expect(component.canAccept()).toBe(true);
  });

  it('A6: proceedsSats is the net price, NOT price + postage (the headline figure the seller reads)', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildOfferPsbt());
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
    component.onPasteChange(buildOfferPsbt({
      outputs: [
        { address: TEST_OFFER_BUYER_ORDINALS_ADDRESS, amount: 400 },
        { address: TEST_PAYMENT_ADDRESS, amount: PRICE + CAT.value },
        { address: TEST_OFFER_BUYER_PAYMENT_ADDRESS, amount: 40_000 },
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
    const { component, settle } = await sellerReady([{ ...CAT_HOLDING, value: bigCat.value }]);
    component.onPasteChange(buildOfferPsbt({ sellerUtxo: bigCat }));
    await settle();

    expect(component.validationResult()).toEqual({
      ok: true, pricePaidSats: PRICE, postageSats: bigCat.value, sellerInputValueSats: bigCat.value,
      // The offer's buyer side, named by the SDK so a policy can check who it pays.
      buyerAddresses: [TEST_OFFER_BUYER_ORDINALS_ADDRESS, TEST_OFFER_BUYER_PAYMENT_ADDRESS],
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
describe('AcceptOffer: everything on the cat\'s sat is sold together', () => {
  const onSat = (outpoint: string, offset: number) => `${outpoint}:${offset}`;
  const sameSat = (outpoint: string): CatUtxoContent => ({
    indexed: true,
    assets: [
      { kind: 'cat', id: `${'a'.repeat(64)}i0`, number: 42, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
      { kind: 'cat', id: `${'b'.repeat(64)}i0`, number: 4242, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
      { kind: 'inscription', id: `${'c'.repeat(64)}i0`, number: 7, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
    ],
    runeNames: [],
  });
  const otherSat = (outpoint: string): CatUtxoContent => ({
    indexed: true,
    assets: [
      { kind: 'cat', id: `${'a'.repeat(64)}i0`, number: 42, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
      { kind: 'inscription', id: `${'c'.repeat(64)}i0`, number: 7, satpoint: onSat(outpoint, 1), sat: 1_000_001 },
    ],
    runeNames: [],
  });

  it('a sat with two cats and an inscription: the accept goes through and the page holds all three', async () => {
    const { component, settle } = await sellerReady([CAT_HOLDING], sameSat);
    component.onPasteChange(buildOfferPsbt());
    await settle();

    expect(component.canAccept()).toBe(true);
    expect(component.catUtxoContent()?.assets.map((a) => a.number)).toEqual([42, 4242, 7]);
    expect(component.satAssetsLead()).toBe('You sell everything on this sat:');
  });

  it('an inscription on another sat of the cat UTXO: the accept is refused and the refusal names it', async () => {
    const { component, settle } = await sellerReady([CAT_HOLDING], otherSat);
    component.onPasteChange(buildOfferPsbt());
    await settle();

    expect(component.canAccept()).toBe(false);
    expect(component.errorLine()).toContain(`inscription ${'c'.repeat(64)}i0`);
  });

  it('an item away from offset 0 is refused before the click as offset-not-zero, with the sentence that names it', async () => {
    const { component, orchestrator, settle } = await sellerReady([CAT_HOLDING], otherSat);
    component.onPasteChange(buildOfferPsbt());
    await settle();

    expect(orchestrator.getSnapshot().acceptRefusal?.reason).toBe('offset-not-zero');
    expect(component.state()).toBe('parsed');
    // The list stays, but not as "this sat": the coin carries something on another one.
    expect(component.satAssetsLead()).toBe('On this coin:');
    expect(component.errorLine()).toBe(`inscription ${'c'.repeat(64)}i0 does not sit on the first sat of this coin. A coin like this cannot be traded for now.`);
  });

  it('names every item on the coin once: a lockTime-21 reveal that is a cat and an inscription under one id is one name', async () => {
    const reveal = `${'a'.repeat(64)}i0`;
    const revealTwice = (outpoint: string): CatUtxoContent => ({
      indexed: true,
      assets: [
        { kind: 'cat', id: reveal, number: 42, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
        { kind: 'inscription', id: reveal, number: 9, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
        { kind: 'cat', id: `${'b'.repeat(64)}i0`, number: 4242, satpoint: onSat(outpoint, 0), sat: 1_000_000 },
      ],
      runeNames: [],
      runeBalances: null,
    });
    const { component, orchestrator, settle } = await sellerReady([CAT_HOLDING], revealTwice);
    component.onPasteChange(buildOfferPsbt());
    await settle();

    expect(orchestrator.getSnapshot().expectedInscriptionIds).toEqual([reveal, `${'b'.repeat(64)}i0`]);
    expect(orchestrator.getSnapshot().acceptRefusal).toBeNull();
    expect(component.canAccept()).toBe(true);
  });
});

describe('rejectionToHuman: one sentence per SDK rejection reason', () => {

  const REJECTION_CASES: Array<[string, string]> = [
    ['malformed-offer-psbt', "The offer isn't a valid PSBT (bad magic bytes, parse failure, or no inputs)."],
    ['missing-seller-input', "The offer's input 0 doesn't reference your cat."],
    // wrong-postage does not pin 546: ord preserves the cat's real UTXO
    // value on output 0, so the only invariant is the dust floor.
    ['wrong-postage', 'The cat output value is below the dust floor.'],
    ['wrong-price', 'The seller-payment output is below your floor price.'],
    ['wrong-price-exact', "The offer's price doesn't exactly match the expected amount."],
    ['wrong-seller-input-value', "The offer's declared seller-input value doesn't match your cat's on-chain value."],
    ['sighash-not-all', 'The offer commits with a sighash other than SIGHASH_ALL, so it is not accepted.'],
    ['sighash-flag-byte-not-all', 'A signature in the offer uses a sighash flag byte other than SIGHASH_ALL (0x01).'],
    ['buyer-input-unsigned', "The buyer hasn't signed all their funding inputs yet."],
    ['missing-seller-payment-output', "The offer's payment output is missing."],
    ['payment-output-wrong-address', 'The seller-payment output is going to a different address than expected.'],
    ['cat-output-not-spendable', 'The cat output has no valid address, so it would be unspendable.'],
    ['cat-output-wrong-address', "The cat output is going to a different address than the buyer's receive address."],
    ['change-output-wrong-address', "The buyer's change output is going to an unexpected address."],
    ['seller-input-signed', "The offer already carries a signature on your cat's input. An offer must leave that input for you to sign."],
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

describe('AcceptOffer: URL prefill via ?offer=&catTxid=&catVout=', () => {

  it('URL supplies offer + catOutpoint → offer is pasted, but expectedCatUtxo stays null until a held cat confirms it (A14)', async () => {
    const offer = buildOfferPsbt();
    const { component, spies, orchestrator } = await setup({
      offer,
      catTxid: CAT.txid,
      catVout: String(CAT.vout),
    });
    // urlCatOutpoint is populated from the URL (raw, untrusted) ...
    expect(component.urlCatOutpoint()).toEqual({ txid: CAT.txid, vout: CAT.vout });
    expect(spies.setPastedOffer).toHaveBeenCalledWith(offer);
    expect(orchestrator.getSnapshot().pastedOffer).toBe(offer);
    // ... but with no wallet connected there are no holdings, so the URL
    // outpoint resolves to no cat and the expected cat is NOT set from
    // the link alone.
    expect(component.urlCatHolding()).toBeNull();
    expect(orchestrator.getSnapshot().expectedCatUtxo).toBeNull();
  });

  it('URL missing catTxid → urlCatOutpoint stays null; orchestrator gets pasted offer only', async () => {
    const { component, spies, orchestrator } = await setup({ offer: 'cHNidP8BAA==' });
    expect(component.urlCatOutpoint()).toBeNull();
    expect(spies.setPastedOffer).toHaveBeenCalledWith('cHNidP8BAA==');
    expect(orchestrator.getSnapshot().expectedCatUtxo).toBeNull();
  });

  it('no URL params → orchestrator receives nothing at init; state stays idle', async () => {
    const { component, spies } = await setup();
    expect(component.urlCatOutpoint()).toBeNull();
    expect(spies.setPastedOffer).not.toHaveBeenCalled();
    expect(component.state()).toBe('idle');
  });

  it('an offer from the link: its PSBT text is folded away as "show", not offered as the paste fallback', async () => {
    const { component } = await setup({ offer: '  cHNidP8BAA==  ' });
    expect(component.offerFromLink()).toBe(true);
    expect(component.pasteOpen()).toBe(false);
  });

  it('no offer: the paste field is the folded fallback; it opens once something is pasted, and is no link offer', async () => {
    const { component } = await setup();
    expect(component.offerFromLink()).toBe(false);
    expect(component.pasteOpen()).toBe(false);
    component.onPasteChange('cHNidP8BAA==');
    expect(component.offerFromLink()).toBe(false);
    expect(component.pasteOpen()).toBe(true);
  });

  it('a link offer replaced by a pasted one counts as pasted', async () => {
    const { component } = await setup({ offer: 'cHNidP8BAA==' });
    component.onPasteChange('cHNidP8BAQ==');
    expect(component.offerFromLink()).toBe(false);
    expect(component.pasteOpen()).toBe(true);
  });

  it('disableFloorGate is called on init (opts out of the SDK safety-net): the floor is 0', async () => {
    const { spies, component } = await setup();
    expect(spies.disableFloorGate).toHaveBeenCalled();
    expect(component.floorPriceSats()).toBe(0);
  });
});

describe('AcceptOffer: wallet-driven picker/payment wiring', () => {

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
    // buyer-side make-offer fix.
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
    });
  });

  it('picker selection overrides urlCatOutpoint when both are present', async () => {
    const { component, spies, orchestrator, walletService, lookup, settle } = await setup({
      catTxid: CAT.txid,
      catVout: '0',
    });
    const holding: MyCatHolding = {
      catNumber: 999,
      inscriptionId: 'inscription-999-i0',
      txid: 'c'.repeat(64),
      vout: 2,
      value: 546,
    } as MyCatHolding;
    lookup.getMyHoldingsImpl.mockReturnValue(of([holding]));
    walletService.connectedWalletSubject.next(testWallet());
    await settle(8);

    component.onCatPick('inscription-999-i0');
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

describe('AcceptOffer: A14: the URL cat outpoint is trusted only when the seller holds it', () => {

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
    expect(component.catPickValue()).toBe(CAT_HOLDING.inscriptionId);
  });

  it('URL outpoint is NOT a holding → urlCatHolding is null, the expected cat is never set from the link', async () => {
    // Wallet holds a DIFFERENT cat than the one the buyer's link names.
    const otherCat: MyCatHolding = {
      txid: 'd'.repeat(64), vout: 0, value: 546, catNumber: 7, inscriptionId: 'inscription-other-i0',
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

  it('a buyer-forged link (outpoint the seller does not hold) + a matching offer cannot reach a valid accept', async () => {
    // The link and the offer both name CAT, the wallet is connected (so the
    // seller-payment address IS set), but the seller holds no cats (empty
    // holdings, the LookupStub default). Without a verified holding the
    // expected cat is never set, so the validator never runs: the offer
    // cannot be accepted even though it is structurally fine for CAT.
    const { component, walletService, settle } = await setup({ catTxid: CAT.txid, catVout: String(CAT.vout) });
    walletService.connectedWalletSubject.next(testWallet());
    await settle();

    component.onPasteChange(buildOfferPsbt());
    await settle();

    expect(component.urlCatHolding()).toBeNull();
    expect(component.canAccept()).toBe(false);
    expect(component.state()).toBe('idle');
  });
});

describe('AcceptOffer: form actions', () => {

  it('onPasteChange forwards to orchestrator', async () => {
    const { component, spies } = await setup();
    component.onPasteChange('cHNidP8BAA==');
    expect(spies.setPastedOffer).toHaveBeenCalledWith('cHNidP8BAA==');
  });

  it('onFloorPriceChange with empty string → orchestrator floor=0 (accept any positive offer)', async () => {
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

  it('a floor above the offer\'s price rejects it as wrong-price', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildOfferPsbt());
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

  it('onFloorPriceChange with negative → orchestrator not called', async () => {
    const { component, spies } = await setup();
    spies.setFloorPriceSats.mockClear();
    component.onFloorPriceChange('-1');
    expect(spies.setFloorPriceSats).not.toHaveBeenCalled();
  });

  it('onAcceptClick has the wallet sign input 0 and broadcasts the finished transaction', async () => {
    provider = installFakeCat21Provider();
    const { component, spies, broadcast, settle } = await sellerReady();
    component.onPasteChange(buildOfferPsbt());
    await settle();
    expect(component.canAccept()).toBe(true);

    await component.onAcceptClick();
    await settle();

    expect(spies.acceptOffer).toHaveBeenCalledTimes(1);
    // The seller signs the cat input only; the buyer already signed theirs.
    expect(provider.requests.map((r) => r.signAtIndex)).toEqual([[0]]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    const txHex = broadcast.mock.calls[0]![0];
    expect(component.state()).toBe('success');
    expect(component.successTxId()).toBe(`txid-of-${txHex.length}`);
  });

  it('a wallet that refuses to sign leaves the offer unbroadcast and the error on the page', async () => {
    provider = installFakeCat21Provider();
    provider.rejectWith(CAT21_WALLET_USER_REJECTION);
    const { component, broadcast, settle } = await sellerReady();
    component.onPasteChange(buildOfferPsbt());
    await settle();

    await component.onAcceptClick();
    await settle();

    expect(broadcast).not.toHaveBeenCalled();
    expect(component.state()).toBe('error');
    expect(component.errorMessage()).toBe('User rejected signing PSBT request');
  });

  it('onResetClick calls orchestrator.reset() + clears local state', async () => {
    const { component, spies, settle } = await sellerReady();
    component.onPasteChange(buildOfferPsbt());
    component.onFloorPriceChange('50000');
    component.onCatPick('inscription-x-i0');
    await settle();

    component.onResetClick();
    expect(spies.reset).toHaveBeenCalled();
    expect(component.pastedOffer()).toBeNull();
    expect(component.selectedInscriptionId()).toBeNull();
    expect(component.floorPriceInput()).toBe('');
  });
});

describe('AcceptOffer: the offer\'s price before a wallet is connected', () => {
  // SEAM TEST, load-bearing: before connecting the page shows what the pasted
  // offer claims (the SDK's unverifiedPreview), laid out by the same proceeds
  // ledger the checked offer uses. A cat on a 30 000-sat coin pins that the
  // seller's coin value comes from the offer, not a 546 default.
  it('shows the claimed price and the cat\'s sats back before connecting, and no checked proceeds', async () => {
    const big = { ...CAT, value: 30_000 };
    const { component, settle } = await setup();
    component.onPasteChange(buildOfferPsbt({ sellerUtxo: big }));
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

  it('shows nothing for a paste that is not an offer', async () => {
    const { component, settle } = await setup();
    component.onPasteChange('not a psbt');
    await settle();
    expect(component.claimedProceeds()).toBeNull();
  });

  it('hands over to the checked proceeds once the seller\'s wallet holding the cat connects', async () => {
    const { component, settle } = await sellerReady();
    component.onPasteChange(buildOfferPsbt());
    await settle();
    expect(component.claimedProceeds()).toBeNull();
    expect(component.acceptProceeds()?.totalSats).toBe(PRICE);
  });
});
