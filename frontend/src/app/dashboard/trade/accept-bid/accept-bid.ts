import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { EMPTY, firstValueFrom } from 'rxjs';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  awaitsClick,
  Cat21Holding,
  buildProceedsLedger,
  AcceptBidSnapshot,
  CapabilitySupport,
  CatUtxoRefusedError,
  Cat21AcceptBidOrchestrator,
  Cat21BidRejectionReason,
  Cat21Service,
  WalletCapability,
  capabilityOf,
  formatSatAmount,
  parseAcceptBidQueryParams,
  parseSatAmountInput,
  toPaymentAddress,
  UtxoContentScanner,
  WalletService,
  ToldSentence,
} from 'ordpool-sdk';

import { AssetConsent, CatCoinConsent } from '../../../shared/asset-consent/asset-consent';
import { LandingInfo } from '../../../shared/landing-info/landing-info';
import { CatSatAssets } from '../../../shared/cat-sat-assets/cat-sat-assets';
import { coinCarriesCat } from '../../../shared/coin-carries-cat';
import { namesForWholeCoin } from '../../../shared/coin-names';
import { bitcoinNetwork } from '../../../shared/sdk-tokens';

import { CatUtxoLookupService, findHoldingAtOutpoint } from '../../../shared/cat-utxo-lookup.service';
import { PsbtExportBridgeService } from '../../../shared/psbt-export-bridge/psbt-export-bridge.service';
import { rxResourceFixed } from '../../../shared/rx-resource-fixed';
import { WalletCapabilityNotice } from '../../../shared/wallet-capability-notice/wallet-capability-notice';
import { WalletConnect } from '../../../shared/wallet-connect/wallet-connect';
import { ShortenString } from '../../../shared/shorten-string';
import { CostLine, CostRow } from '../../../shared/cost-line/cost-line';
import { OrdAddressNotice } from '../../../shared/ord-address-notice/ord-address-notice';
import { SentenceCounts } from '../../../shared/sentence-counts/sentence-counts';
import { WalletAsk } from '../../../shared/wallet-waiting-notice/wallet-ask';
import { RequestLeftOpen } from '../../../shared/wallet-waiting-notice/request-left-open';
import { WalletWaitingNotice } from '../../../shared/wallet-waiting-notice/wallet-waiting-notice';
import { OutpointLink } from '../../../shared/outpoint-link';
import { txStatus } from '../../../shared/tx-status';
import { TypedSatsUsd } from '../../../shared/money/typed-sats-usd';
import { UnsureSend, UnsureSendNotice } from '../../../shared/unsure-send/unsure-send';
import { openSends, OpenSendsService } from '../../../shared/open-sends/open-sends.service';

@Component({
  selector: 'app-accept-bid',
  templateUrl: './accept-bid.html',
  imports: [TypedSatsUsd, OutpointLink, UnsureSendNotice, SentenceCounts, WalletWaitingNotice, RequestLeftOpen, CatSatAssets, RouterLink, WalletConnect, WalletCapabilityNotice, ShortenString, CostLine, OrdAddressNotice, AssetConsent, LandingInfo],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AcceptBid implements OnInit {
  private psbtBridge = inject(PsbtExportBridgeService);
  private walletService = inject(WalletService);
  private lookup = inject(CatUtxoLookupService);
  private route = inject(ActivatedRoute);
  private destroyRef = inject(DestroyRef);

  /**
   * The framework-agnostic accept-bid orchestrator, CONSTRUCTED. Accept
   * carries no funding (the buyer's inputs in the PSBT fund it), so it needs a
   * broadcast port, the network, and the shared scanner's cat UTXO read (the
   * SDK refuses to sell a cat UTXO ord would not move and names what is on
   * it). `postTransaction` resolves to a txid, which we
   * wrap into the port's `BroadcastOutcome` (bids are standard-size -> mempool).
   *
   * The `inject(..., { optional: true }) ??` prefix is the unit-test seam: in
   * production nothing provides the SDK class, so it resolves to `null` and the
   * real orchestrator is `new`-constructed here (the deps are `inject`ed inside
   * the fallback, so a spec that provides a drivable stub short-circuits them).
   */
  private orch = inject(Cat21AcceptBidOrchestrator, { optional: true })
    ?? ((): Cat21AcceptBidOrchestrator => {
      const cat21 = inject(Cat21Service);
      const network = inject(bitcoinNetwork);
      return new Cat21AcceptBidOrchestrator(inject(WalletAsk).markSending({
        broadcast: (hex) => firstValueFrom(cat21.postTransaction(hex)).then((txid) => ({ txid, channel: 'mempool' as const })),
        txStatus: inject(txStatus),
        network,
        catUtxoContent: inject(UtxoContentScanner),
        openSends: inject(openSends),
      }));
    })();

  /** The sale that may have gone out without a clear answer; while it is open no second one can be signed. */
  readonly unsure = new UnsureSend();

  private readonly openSends = inject(OpenSendsService);
  /** This page already sent the chosen cat, or may have. Both transactions spend the cat's coin, so only one can go through. */
  readonly catAlreadySent = computed(() => {
    const coin = this.expectedCatUtxo();
    return coin !== null && this.openSends.spends(coin);
  });

  private snap = signal<AcceptBidSnapshot>(this.orch.getSnapshot());

  /** Everything on the cat's sat; the SDK lets it move as one (CatSatAssets). */
  readonly catUtxoContent = computed(() => this.snap().catUtxoContent);

  readonly txLinkBase = 'https://ordpool.space/tx/';

  // ---------- Live state ----------

  /** Connected wallet from WalletService (pushed into the orchestrator via setWallet). */
  readonly connectedWallet = toSignal(this.walletService.connectedWallet$, { initialValue: null });

  /** The matrix capability this page drives; feeds the disabled-action notice. */
  readonly bidAcceptCapability = WalletCapability.Cat21BidAccept;

  /**
   * True when a wallet is connected but the matrix marks it Unsupported
   * for accepting bids (Alby: its signPsbt can't sign only input 0 and
   * leave the buyer's pre-signed inputs untouched). Template shows the
   * notice instead of the accept flow.
   */
  readonly walletBlocksAccept = computed(() => {
    const w = this.connectedWallet();
    return !!w && capabilityOf(w.type, WalletCapability.Cat21BidAccept).support === CapabilitySupport.Unsupported;
  });

  readonly state = computed(() => this.snap().state);
  /** Whether an open request has reached the sending phase; the button and the notice name it. */
  protected readonly walletAsk = inject(WalletAsk);

  /** The wallet is asked to sign: nothing on the page may look like a cancel (`stayWhileWalletIsAsked`). */
  readonly askingWallet = computed(() => this.state() === 'accepting');

  /** The SDK's sentence while the wallet that was asked is gone and has not answered. */
  readonly requestLeftOpen = computed(() => this.snap().requestLeftOpen);

  /**
   * The SDK's sentence about the last try, for the views that do not show the
   * error line above the button. The SDK clears what does not hold without a wallet.
   */
  readonly errorWithoutWallet = computed(() =>
    (!this.connectedWallet() || this.walletBlocksAccept()) && this.snap().state === 'error' ? this.snap().userMessage : null,
  );

  abandonSignature(): void {
    this.orch.abandonSignature();
  }
  readonly errorMessage = computed(() => this.snap().errorMessage);
  readonly successTxId = computed(() => this.snap().successTxId);
  /** The parsed/validated bid preview (renamed `preview` in the snapshot). */
  readonly parsedBid = computed(() => this.snap().preview);
  readonly validationResult = computed(() => this.snap().validationResult);
  readonly pastedBid = computed(() => this.snap().pastedBid);
  readonly expectedCatUtxo = computed(() => this.snap().expectedCatUtxo);
  readonly floorPriceSats = computed(() => this.snap().floorPriceSats);
  /**
   * ord's accept rule on the seller's coin with the names the page passes
   * (`acceptRefusal`), in the SDK's sentence, before the click. The page
   * names everything the read lists, so what it can report is a coin ord
   * would accept but we do not trade: an item away from offset 0.
   */
  readonly acceptRefusalMessage = computed<ToldSentence | null>(() => {
    const refusal = this.snap().acceptRefusal;
    const cat = this.snap().expectedCatUtxo;
    if (!refusal || !cat) return null;
    const { userMessage, userMessageCounts } = new CatUtxoRefusedError(`${cat.txid}:${cat.vout}`, refusal);
    return { text: userMessage, counts: userMessageCounts };
  });

  /**
   * The sentence before the asset list. A refused coin carries something
   * away from its first sat, so "on this sat" would be wrong there.
   */
  readonly satAssetsLead = computed(() =>
    this.snap().acceptRefusal ? 'On this coin:' : 'You sell everything on this sat:',
  );

  /** The cat coin's confirmation (`CatCoinConsent`): request, out-of-date sentence, the box. */
  readonly consent = new CatCoinConsent(this.snap, this.orch);
  readonly assetConsentRequest = this.consent.request;

  /** The SDK's information lines on the rare sats of the cat's coin that stay the wallet's own; empty when nothing stays. */
  readonly landingInfoDetails = computed(() => this.snap().landingInfoDetails);

  /**
   * The SDK refuses the seller's coin and no confirmation can lift it: ord's
   * accept rule (`acceptRefusal`) without an `assetConsentRequest` (a doubled
   * name, nothing on the coin, a named item missing, an item away from offset
   * 0), or a coin the SDK will not move (`cat-utxo-refused`, a content it could
   * not read; `outpoint-spent`, a coin already spent). The button then says so instead of a price. A refusal that a
   * confirmation lifts shows the checkbox instead.
   */
  readonly coinRefused = computed(() =>
    (this.snap().acceptRefusal !== null && this.snap().assetConsentRequest === null)
    || (this.snap().failureCode === 'cat-utxo-refused' && this.snap().assetConsentRequest === null)
    || this.snap().failureCode === 'outpoint-spent',
  );

  /** The bid on the page is checked and nothing about it has gone out: before the click, and after a declined signature. */
  readonly bidStands = computed(() => awaitsClick(this.snap()));

  /** A valid, parsed bid whose coin is read and passes the accept rule, with every item named. */
  readonly canAccept = computed(() =>
    this.unsure.open() === null && this.bidStands() && this.snap().expectedInscriptionIds !== null && this.snap().acceptRefusal === null
    && this.catUtxoContent() !== null && this.snap().assetConsentGiven && this.floorHeld() && this.catNotOnCoin() === null,
  );

  /**
   * Net sats the seller earns by accepting: the bid's price. NOT
   * price + postage, the cat's own UTXO value (`postageSats`) returns
   * in the same payment output, but those are the cat's sats passing
   * through, not income (audit A6: the headline once added them and
   * overstated proceeds by the whole cat-UTXO value). The summary's
   * headline binds here so the figure is pinned by a unit test, never
   * inline template arithmetic.
   */
  readonly proceedsSats = computed<number | null>(() => this.parsedBid()?.pricePaidSats ?? null);

  /**
   * The line the seller reads before signing, the SDK's buildProceedsLedger:
   * the headline is the net price (`proceedsSats`, A6: never price plus the
   * cat's sats, which would overstate the gain), and Details adds "Cat's sats
   * back to you", the value of the seller's own input (`sellerInputValueSats`),
   * which output 1 pays back with the price. Not output 0 (`postageSats`):
   * that is where the cat lands for the buyer and can hold a different amount.
   * The fee comes out of the buyer's inputs in the bid; it is paid when the
   * accepted transaction confirms.
   *
   * Null until the seller's coin is read (`catUtxoContent`): the price counts
   * from the coin's value, and until then only the bid states that value.
   */
  readonly acceptProceeds = computed<{ totalSats: number; rows: readonly CostRow[] } | null>(() => {
    const bid = this.parsedBid();
    return bid && this.catUtxoContent() ? buildProceedsLedger(bid) : null;
  });

  /**
   * The line before a wallet is connected: the price the pasted bid CLAIMS
   * (`unverifiedPreview`, the SDK's wallet-free `previewCat21Bid`), laid
   * out by the same `buildProceedsLedger`. It is not checked against the
   * seller's cat, payout address or floor until a wallet is connected, so the
   * cost line leads with "The bid pays" and says so; `acceptProceeds` takes
   * over once the orchestrator validates.
   */
  readonly claimedProceeds = computed<{ totalSats: number; rows: readonly CostRow[] } | null>(() => {
    if (this.connectedWallet()) return null;
    const preview = this.snap().unverifiedPreview;
    return preview ? buildProceedsLedger(preview) : null;
  });

  /** Sats in the family's money shape, the same grouping as the cost line. */
  readonly formatSatAmount = formatSatAmount;

  // ---------- Cat picker + local form state ----------

  /**
   * Connected wallet bridged to a signal for the holdings resource params.
   */
  private readonly walletSignal = toSignal(this.walletService.connectedWallet$, { initialValue: null });

  /**
   * Resource that fetches the seller's current cat holdings the moment a
   * wallet connects. Drives the "which of your cats is this bid for"
   * picker so the seller doesn't paste txid:vout by hand.
   */
  readonly holdingsResource = rxResourceFixed({
    params: () => ({ ordinalsAddress: this.walletSignal()?.ordinalsAddress ?? null }),
    stream: ({ params }) =>
      params.ordinalsAddress ? this.lookup.getMyHoldings(params.ordinalsAddress) : EMPTY,
  });

  readonly myHoldings = computed<readonly Cat21Holding[]>(() => this.holdingsResource.value() ?? []);

  readonly selectedCatId = signal<string | null>(null);

  readonly selectedHolding = computed<Cat21Holding | null>(() => {
    const id = this.selectedCatId();
    if (!id) return null;
    return this.myHoldings().find((h) => h.catId === id) ?? null;
  });

  /**
   * The URL-supplied cat outpoint resolved to the seller's matching
   * holding, or null when the URL named no outpoint OR named one this
   * wallet does not actually hold. A buyer controls the accept link, so
   * the raw `urlCatOutpoint` is untrusted input: the orchestrator's
   * expected cat is only ever a cat the seller demonstrably holds (fail
   * closed while holdings are still loading), never an arbitrary outpoint
   * the link asserted. The manual picker (`selectedHolding`) is already
   * holdings-backed; this holds the one-click path to the same bar.
   */
  readonly urlCatHolding = computed<Cat21Holding | null>(() =>
    findHoldingAtOutpoint(this.myHoldings(), this.urlCatOutpoint()),
  );

  /**
   * The one cat the page shows and the bid is checked against: the seller's
   * own pick, else the cat from the buyer's link once it resolves to a holding.
   */
  readonly chosenCat = computed<Cat21Holding | null>(() => (this.selectedCatId() ? this.selectedHolding() : this.urlCatHolding()));

  /** The cat the list shows as chosen, so it never reads "Choose a cat" while a cat is in use. */
  readonly catPickValue = computed(() => this.chosenCat()?.catId ?? '');

  /** The number of the chosen cat when the coin, as last read, does not carry it; else null. */
  readonly catNotOnCoin = computed<{ catNumber: number } | null>(() => {
    const cat = this.chosenCat();
    return cat && coinCarriesCat(this.catUtxoContent(), cat, cat.catNumber) === false ? { catNumber: cat.catNumber } : null;
  });

  /**
   * Cat outpoint the URL-shareable accept link supplied. When the
   * buyer's reply link is `/dashboard/trade/accept?bid=…&catTxid=…&catVout=…`,
   * the seller doesn't have to pick, the outpoint is already known
   * from the bid PSBT's input 0 and can be committed in the URL.
   * Falls back to the picker when either param is missing or when the
   * seller wants to double-check by picking manually.
   */
  readonly urlCatOutpoint = signal<{ txid: string; vout: number } | null>(null);

  readonly floorPriceInput = signal<string>('');
  private readonly floorRead = computed(() => parseSatAmountInput(this.floorPriceInput()));
  /** The lowest price in the field. Empty means none, as 0 does; null is text that is no amount, and never "none". */
  private readonly typedFloor = computed(() => {
    const read = this.floorRead();
    return read.kind === 'amount' ? read.sats : read.kind === 'empty' ? 0 : null;
  });
  readonly floorError = computed(() => {
    const read = this.floorRead();
    return read.kind === 'invalid' ? read.message : null;
  });
  /** Whether the field and the SDK's check hold the same lowest price: nothing is accepted otherwise. */
  private readonly floorHeld = computed(() => this.typedFloor() !== null && this.typedFloor() === this.snap().floorPriceSats);

  /** The bid the page was opened with (`?bid=`: an orderbook bid's Accept or the buyer's link), else null. */
  private readonly linkBid = signal<string | null>(null);

  /** The bid on the page is the one the link brought, so its PSBT text is only there to look at. */
  readonly bidFromLink = computed(() => {
    const fromLink = this.linkBid();
    return fromLink !== null && this.pastedBid() === fromLink;
  });

  /**
   * The paste field is a fallback for a bid made elsewhere (ord), so it
   * stays folded; it opens once someone has pasted something, so the text
   * and the verdict on it stay in view.
   */
  readonly pasteOpen = computed(() => !!this.pastedBid() && !this.bidFromLink());

  /** Why the bid is refused: the SDK's sentence where it has one of its own for the reason, else ours. */
  readonly humanRejection = computed<string | null>(() => {
    const v = this.validationResult();
    if (!v || v.ok) return null;
    if (this.snap().failureCode === 'bid-value-differs') return this.snap().userMessage;
    return rejectionToHuman(v.reason, v.detail);
  });

  /**
   * The error line under the form. An invalid bid is already explained by
   * the rejection box (`humanRejection`, which carries the SDK's detail), so
   * the line stays empty then and the person reads the reason once. The same
   * holds for the sentence already above the confirmation (`consent.tells`).
   */
  readonly errorLine = computed<ToldSentence | null>(() => {
    if (this.state() === 'invalid' && this.humanRejection() !== null) return null;
    const { userMessage, userMessageCounts } = this.snap();
    if (this.consent.tells(userMessage)) return null;
    return userMessage !== null ? { text: userMessage, counts: userMessageCounts } : this.acceptRefusalMessage();
  });

  // ---------- Lifecycle ----------

  /** Audit M5, wallet-swap form reset. See transfer.ts for the rationale. */
  private lastSeenOrdinalsAddress: string | null = null;

  constructor() {
    // Bind the orchestrator snapshot to a signal; unsubscribe on destroy.
    this.destroyRef.onDestroy(this.orch.subscribe((s) => this.snap.set(s)));

    // Push the connected wallet (seller identity) into the orchestrator. Accept
    // signs input 0 with the seller's ORDINALS key, so its wallet context is
    // {type, ordinalsAddress, ordinalsPublicKey}; the payment address shows
    // the SDK a switch of only that address during the signature. setWallet
    // is synchronous here + dedupes internally.
    effect(() => {
      const w = this.connectedWallet();
      this.orch.setWallet(
        w ? { type: w.type, ordinalsAddress: w.ordinalsAddress, ordinalsPublicKey: w.ordinalsPublicKey, paymentAddress: w.paymentAddress } : null,
      );
    });

    // When the seller picks a cat from the dropdown, push it to the
    // orchestrator so its validation knows which cat the pasted bid
    // must reference. The seller's payment address auto-fills too,
    // the wallet's ordinals address is the seller's ordinals address,
    // which is where the cat lives and where the funds come back to
    // (per the ord-style offer protocol).
    effect(() => {
      const chosen = this.chosenCat();
      const wallet = this.walletSignal();
      // Picker takes precedence when the seller has actively picked
      // a cat. The URL-supplied outpoint is the fallback so a one-click
      // accept-link from the buyer doesn't require picking anything, but
      // only after it resolves to a cat the seller actually holds
      // (`urlCatHolding`); a link naming an outpoint this wallet does not
      // hold yields null here, so the expected cat is never set from
      // untrusted link data (audit A14).
      this.orch.setExpectedCatUtxo(chosen ? { txid: chosen.txid, vout: chosen.vout } : null);
      if (wallet) {
        // Seller's "payment" output goes to whichever address the
        // seller wants their BTC. Default to their connected wallet's
        // payment address (the typical case); the buyer's bid
        // builds the seller-payment-output against this address.
        // The setter is branded, `toPaymentAddress` is where we ratify
        // "this is the wallet's payment address, not its ordinals one".
        this.orch.setExpectedSellerPaymentAddress(toPaymentAddress(wallet.paymentAddress));
      }
    });

    // The seller sells the whole coin and the page lists everything on it
    // before the click (CatSatAssets), so the names are the cats and
    // inscriptions the read lists (`namesForWholeCoin`). No read yet, no names: `acceptBid()`
    // refuses to start without them. While the same coin is only read again its
    // question stands, and so do the names it was asked for: `canAccept` waits.
    // They stand under a confirmed question too: other names would ask another
    // one, for contents the seller has just confirmed.
    effect(() => {
      if (this.assetConsentRequest() !== null && (this.catUtxoContent() === null || this.consent.checked())) return;
      this.orch.setExpectedNames(namesForWholeCoin(this.catUtxoContent(), this.expectedCatUtxo()));
    });

    // Wallet-swap form reset (audit M5).
    effect(() => {
      const w = this.walletSignal();
      const current = w?.ordinalsAddress ?? null;
      if (this.lastSeenOrdinalsAddress === null) {
        this.lastSeenOrdinalsAddress = current;
        return;
      }
      if (this.lastSeenOrdinalsAddress === current) return;
      this.lastSeenOrdinalsAddress = current;
      this.selectedCatId.set(null);
      this.floorPriceInput.set('');
      // pastedBid / parsedBid are owned by the orchestrator's own
      // wallet-change reset (Cat21AcceptBidOrchestrator).
    });

  }

  ngOnInit(): void {
    // Opt out of the SDK's floor safety-net. The seller sees
    // `pricePaidSats` in the summary panel before signing, so the
    // human IS the check. The floor input stays available for
    // sellers who WANT to enforce a minimum (raise the value → SDK
    // validator auto-rejects lowballs). Bot / headless consumers
    // keep the null-required gate (see docstring on
    // `disableFloorGate`).
    this.orch.disableFloorGate();

    // Auto-fill from ?bid=…&catTxid=…&catVout=… so a buyer can hand
    // the seller a one-click accept link. The SDK's
    // `parseAcceptBidQueryParams` is the canonical parser, matches
    // the shape `buildAcceptBidQueryParams` produces on the place-bid
    // page. Malformed values (bad txid, negative vout) come back null
    // so a tampered URL degrades to the manual-paste flow.
    const parsed = parseAcceptBidQueryParams(this.route.snapshot.queryParams);
    if (parsed.catOutpoint) {
      this.urlCatOutpoint.set(parsed.catOutpoint);
    }
    if (parsed.bidBase64) {
      // Trimmed as the orchestrator stores it, so `bidFromLink` compares like with like.
      this.linkBid.set(parsed.bidBase64.trim());
      this.orch.setPastedBid(parsed.bidBase64);
    }
  }

  // ---------- Commands ----------

  onPasteChange(value: string): void {
    this.orch.setPastedBid(value);
  }

  onCatPick(catId: string): void {
    this.selectedCatId.set(catId || null);
  }

  onFloorPriceChange(value: string): void {
    this.floorPriceInput.set(value);
    const floor = this.typedFloor();
    if (floor !== null) this.orch.setFloorPriceSats(floor);
  }

  async onAcceptClick(): Promise<void> {
    if (!this.floorHeld()) return;
    // Pass the export/paste bridge unconditionally: injected wallets ignore it,
    // a watch-only (xpub) wallet signs through it. The bridge is
    // Observable-based; the orchestrator wants a Promise, so bridge it. The
    // orchestrator signs+broadcasts internally and updates its snapshot, so
    // there is nothing to bind here.
    try {
      await this.orch.acceptBid((unsigned) => firstValueFrom(this.psbtBridge.promptForSignedPsbt(unsigned)));
    } catch (err) {
      this.unsure.take(err);
      // Error fields are already populated in the orchestrator snapshot.
    }
  }

  onResetClick(): void {
    this.unsure.clear();
    this.orch.reset();
    this.selectedCatId.set(null);
    this.floorPriceInput.set('');
    this.holdingsResource.reload();
  }
}

export function rejectionToHuman(reason: Cat21BidRejectionReason, detail?: string): string {
  switch (reason) {
    case 'malformed-bid-psbt':
      return `The bid isn't a valid PSBT (bad magic bytes, parse failure, or no inputs). ${detail ?? ''}`.trim();
    case 'missing-seller-input':
      return `The bid's input 0 doesn't reference your cat. ${detail ?? ''}`.trim();
    case 'wrong-postage':
      // The cat output value must be at least the dust floor. It is NOT
      // pinned to 546: ord preserves the cat's real UTXO value on the
      // bid's output 0 (see the SDK bid builder / ord `offer create`),
      // so any-size cat is legal as long as it clears dust.
      return `The cat output value is below the dust floor. ${detail ?? ''}`.trim();
    case 'wrong-price':
      return `The seller-payment output is below your floor price. ${detail ?? ''}`.trim();
    case 'wrong-price-exact':
      return `The bid's price doesn't exactly match the expected amount. ${detail ?? ''}`.trim();
    case 'wrong-seller-input-value':
      return `The bid's declared seller-input value doesn't match your cat's on-chain value. ${detail ?? ''}`.trim();
    case 'sighash-not-all':
      return `The bid commits with a sighash other than SIGHASH_ALL, so it is not accepted. ${detail ?? ''}`.trim();
    case 'sighash-flag-byte-not-all':
      return `A signature in the bid uses a sighash flag byte other than SIGHASH_ALL (0x01). ${detail ?? ''}`.trim();
    case 'buyer-input-unsigned':
      return `The buyer hasn't signed all their funding inputs yet. ${detail ?? ''}`.trim();
    case 'missing-seller-payment-output':
      return `The bid's payment output is missing. ${detail ?? ''}`.trim();
    case 'payment-output-wrong-address':
      return `The seller-payment output is going to a different address than expected. ${detail ?? ''}`.trim();
    case 'cat-output-not-spendable':
      return `The cat output has no valid address, so it would be unspendable. ${detail ?? ''}`.trim();
    case 'cat-output-wrong-address':
      return `The cat output is going to a different address than the buyer's receive address. ${detail ?? ''}`.trim();
    case 'change-output-wrong-address':
      return `The buyer's change output is going to an unexpected address. ${detail ?? ''}`.trim();
    case 'prevout-missing':
      return `A buyer input references a coin that isn't on chain, so its signature can't be verified. ${detail ?? ''}`.trim();
    case 'prevout-script-mismatch':
      return `A buyer input's declared script doesn't match the coin on chain. ${detail ?? ''}`.trim();
    case 'prevout-amount-mismatch':
      return `A buyer input's declared value doesn't match the coin on chain. ${detail ?? ''}`.trim();
    case 'unsupported-input-type':
      return `A signed buyer input uses a type we can't verify (not P2TR or P2WPKH). ${detail ?? ''}`.trim();
    case 'signature-missing':
      return `The buyer hasn't signed one of their funding inputs. ${detail ?? ''}`.trim();
    case 'signature-invalid':
      return `A buyer signature in the bid doesn't verify against the coin it spends. ${detail ?? ''}`.trim();
    case 'duplicate-input':
      return `The bid spends the same coin twice, so no block can include it. ${detail ?? ''}`.trim();
    case 'inputs-below-outputs':
      return `The bid pays out more than its coins hold, so no block can include it. ${detail ?? ''}`.trim();
    case 'fee-below-minimum':
      return `The bid's network fee is below the minimum that nodes accept. Ask the buyer for a new bid with a higher fee. ${detail ?? ''}`.trim();
    case 'seller-input-signed':
      return `The bid already carries a signature on your cat's input. A bid must leave that input for you to sign. ${detail ?? ''}`.trim();
    default: {
      // Compile-time exhaustiveness: a new Cat21BidRejectionReason in the
      // SDK fails the build here instead of silently hitting a generic string.
      const unhandled: never = reason;
      return `Rejected: ${String(unhandled)} ${detail ?? ''}`.trim();
    }
  }
}
