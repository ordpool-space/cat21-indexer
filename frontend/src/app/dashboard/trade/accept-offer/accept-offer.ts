import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { EMPTY, firstValueFrom } from 'rxjs';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  buildProceedsLedger,
  AcceptOfferSnapshot,
  CapabilitySupport,
  CatUtxoRefusedError,
  Cat21AcceptOfferOrchestrator,
  Cat21OfferRejectionReason,
  Cat21Service,
  WalletCapability,
  capabilityOf,
  formatSatAmount,
  parseAcceptOfferQueryParams,
  toPaymentAddress,
  UtxoContentScanner,
  WalletService,
} from 'ordpool-sdk';

import { CatSatAssets } from '../../../shared/cat-sat-assets/cat-sat-assets';
import { namesForWholeCoin } from '../../../shared/coin-names';
import { bitcoinNetwork } from '../../../shared/sdk-tokens';

import { CatUtxoLookupService, MyCatHolding, findHoldingAtOutpoint } from '../../../shared/cat-utxo-lookup.service';
import { PsbtExportBridgeService } from '../../../shared/psbt-export-bridge/psbt-export-bridge.service';
import { rxResourceFixed } from '../../../shared/rx-resource-fixed';
import { WalletCapabilityNotice } from '../../../shared/wallet-capability-notice/wallet-capability-notice';
import { WalletConnect } from '../../../shared/wallet-connect/wallet-connect';
import { ShortenString } from '../../../shared/shorten-string';
import { CostLine, CostRow } from '../../../shared/cost-line/cost-line';
import { OrdAddressNotice } from '../../../shared/ord-address-notice/ord-address-notice';

@Component({
  selector: 'app-accept-offer',
  templateUrl: './accept-offer.html',
  imports: [CatSatAssets, RouterLink, WalletConnect, WalletCapabilityNotice, ShortenString, CostLine, OrdAddressNotice],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AcceptOffer implements OnInit {
  private psbtBridge = inject(PsbtExportBridgeService);
  private walletService = inject(WalletService);
  private lookup = inject(CatUtxoLookupService);
  private route = inject(ActivatedRoute);
  private destroyRef = inject(DestroyRef);

  /**
   * The framework-agnostic accept-offer orchestrator, CONSTRUCTED. Accept
   * carries no funding (the buyer's inputs in the PSBT fund it), so it needs a
   * broadcast port, the network, and the shared scanner's cat UTXO read (the
   * SDK refuses to sell a cat UTXO ord would not move and names what is on
   * it). `postTransaction` resolves to a txid, which we
   * wrap into the port's `BroadcastOutcome` (offers are standard-size -> mempool).
   *
   * The `inject(..., { optional: true }) ??` prefix is the unit-test seam: in
   * production nothing provides the SDK class, so it resolves to `null` and the
   * real orchestrator is `new`-constructed here (the deps are `inject`ed inside
   * the fallback, so a spec that provides a drivable stub short-circuits them).
   */
  private orch = inject(Cat21AcceptOfferOrchestrator, { optional: true })
    ?? ((): Cat21AcceptOfferOrchestrator => {
      const cat21 = inject(Cat21Service);
      const network = inject(bitcoinNetwork);
      return new Cat21AcceptOfferOrchestrator({
        broadcast: (hex) => firstValueFrom(cat21.postTransaction(hex)).then((txid) => ({ txid, channel: 'mempool' as const })),
        network,
        catUtxoContent: inject(UtxoContentScanner),
      });
    })();

  private snap = signal<AcceptOfferSnapshot>(this.orch.getSnapshot());

  /** Everything on the cat's sat; the SDK lets it move as one (CatSatAssets). */
  readonly catUtxoContent = computed(() => this.snap().catUtxoContent);

  readonly txLinkBase = 'https://ordpool.space/tx/';

  // ---------- Live state ----------

  /** Connected wallet from WalletService (pushed into the orchestrator via setWallet). */
  readonly connectedWallet = toSignal(this.walletService.connectedWallet$, { initialValue: null });

  /** The matrix capability this page drives; feeds the disabled-action notice. */
  readonly offerAcceptCapability = WalletCapability.Cat21OfferAccept;

  /**
   * True when a wallet is connected but the matrix marks it Unsupported
   * for accepting offers (Alby: its signPsbt can't sign only input 0 and
   * leave the buyer's pre-signed inputs untouched). Template shows the
   * notice instead of the accept flow.
   */
  readonly walletBlocksAccept = computed(() => {
    const w = this.connectedWallet();
    return !!w && capabilityOf(w.type, WalletCapability.Cat21OfferAccept).support === CapabilitySupport.Unsupported;
  });

  readonly state = computed(() => this.snap().state);
  readonly errorMessage = computed(() => this.snap().errorMessage);
  readonly successTxId = computed(() => this.snap().successTxId);
  /** The parsed/validated offer preview (renamed `preview` in the snapshot). */
  readonly parsedOffer = computed(() => this.snap().preview);
  readonly validationResult = computed(() => this.snap().validationResult);
  readonly pastedOffer = computed(() => this.snap().pastedOffer);
  readonly expectedCatUtxo = computed(() => this.snap().expectedCatUtxo);
  readonly floorPriceSats = computed(() => this.snap().floorPriceSats);
  /**
   * ord's accept rule on the seller's coin with the names the page passes
   * (`acceptRefusal`), in the SDK's sentence, before the click. The page
   * names everything the read lists, so what it can report is a coin ord
   * would accept but we do not trade: an item away from offset 0.
   */
  readonly acceptRefusalMessage = computed<string | null>(() => {
    const refusal = this.snap().acceptRefusal;
    const cat = this.snap().expectedCatUtxo;
    return refusal && cat ? new CatUtxoRefusedError(`${cat.txid}:${cat.vout}`, refusal).userMessage : null;
  });

  /**
   * The sentence before the asset list. A refused coin carries something
   * away from its first sat, so "on this sat" would be wrong there.
   */
  readonly satAssetsLead = computed(() =>
    this.snap().acceptRefusal ? 'On this coin:' : 'You sell everything on this sat:',
  );

  /** A valid, parsed offer whose coin passes the accept rule, with every item named. */
  readonly canAccept = computed(() =>
    this.snap().state === 'parsed' && this.snap().expectedInscriptionIds !== null && this.snap().acceptRefusal === null,
  );

  /**
   * Net sats the seller earns by accepting: the offer's price. NOT
   * price + postage, the cat's own UTXO value (`postageSats`) returns
   * in the same payment output, but those are the cat's sats passing
   * through, not income (audit A6: the headline once added them and
   * overstated proceeds by the whole cat-UTXO value). The summary's
   * headline binds here so the figure is pinned by a unit test, never
   * inline template arithmetic.
   */
  readonly proceedsSats = computed<number | null>(() => this.parsedOffer()?.pricePaidSats ?? null);

  /**
   * The line the seller reads before signing, the SDK's buildProceedsLedger:
   * the headline is the net price (`proceedsSats`, A6: never price plus the
   * cat's sats, which would overstate the gain), and Details adds "Cat's sats
   * back to you", the value of the seller's own input (`sellerInputValueSats`),
   * which output 1 pays back with the price. Not output 0 (`postageSats`):
   * that is where the cat lands for the buyer and can hold a different amount.
   * The fee comes out of the buyer's inputs in the offer; it is paid when the
   * accepted transaction confirms.
   */
  readonly acceptProceeds = computed<{ totalSats: number; rows: readonly CostRow[] } | null>(() => {
    const offer = this.parsedOffer();
    return offer ? buildProceedsLedger(offer) : null;
  });

  /**
   * The line before a wallet is connected: the price the pasted offer CLAIMS
   * (`unverifiedPreview`, the SDK's wallet-free `previewCat21BuyOffer`), laid
   * out by the same `buildProceedsLedger`. It is not checked against the
   * seller's cat, payout address or floor until a wallet is connected, so the
   * cost line leads with "The offer pays" and says so; `acceptProceeds` takes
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
   * wallet connects. Drives the "which of your cats is this offer for"
   * picker so the seller doesn't paste txid:vout by hand.
   */
  readonly holdingsResource = rxResourceFixed({
    params: () => ({ ordinalsAddress: this.walletSignal()?.ordinalsAddress ?? null }),
    stream: ({ params }) =>
      params.ordinalsAddress ? this.lookup.getMyHoldings(params.ordinalsAddress) : EMPTY,
  });

  readonly myHoldings = computed<readonly MyCatHolding[]>(() => this.holdingsResource.value() ?? []);

  readonly selectedInscriptionId = signal<string | null>(null);

  readonly selectedHolding = computed<MyCatHolding | null>(() => {
    const id = this.selectedInscriptionId();
    if (!id) return null;
    return this.myHoldings().find((h) => h.inscriptionId === id) ?? null;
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
  readonly urlCatHolding = computed<MyCatHolding | null>(() =>
    findHoldingAtOutpoint(this.myHoldings(), this.urlCatOutpoint()),
  );

  /**
   * The cat the list shows as chosen: the seller's own pick, else the cat
   * from the buyer's link once it resolves to a holding (the same precedence
   * as the expected cat below), so the list never reads "Choose a cat" while
   * a cat is in use.
   */
  readonly catPickValue = computed(() => this.selectedInscriptionId() ?? this.urlCatHolding()?.inscriptionId ?? '');

  /**
   * Cat outpoint the URL-shareable accept link supplied. When the
   * buyer's reply link is `/dashboard/trade/accept?offer=…&catTxid=…&catVout=…`,
   * the seller doesn't have to pick, the outpoint is already known
   * from the offer PSBT's input 0 and can be committed in the URL.
   * Falls back to the picker when either param is missing or when the
   * seller wants to double-check by picking manually.
   */
  readonly urlCatOutpoint = signal<{ txid: string; vout: number } | null>(null);

  readonly floorPriceInput = signal<string>('');

  /** The offer the page was opened with (`?offer=`: a Bazaar bid's Accept or the buyer's link), else null. */
  private readonly linkOffer = signal<string | null>(null);

  /** The offer on the page is the one the link brought, so its PSBT text is only there to look at. */
  readonly offerFromLink = computed(() => {
    const fromLink = this.linkOffer();
    return fromLink !== null && this.pastedOffer() === fromLink;
  });

  /**
   * The paste field is a fallback for an offer made elsewhere (ord), so it
   * stays folded; it opens once someone has pasted something, so the text
   * and the verdict on it stay in view.
   */
  readonly pasteOpen = computed(() => !!this.pastedOffer() && !this.offerFromLink());

  readonly humanRejection = computed<string | null>(() => {
    const v = this.validationResult();
    if (!v || v.ok) return null;
    return rejectionToHuman(v.reason, v.detail);
  });

  /**
   * The error line under the form. An invalid offer is already explained by
   * the rejection box (`humanRejection`, which carries the SDK's detail), so
   * the line stays empty then and the person reads the reason once.
   */
  readonly errorLine = computed<string | null>(() =>
    this.state() === 'invalid' && this.humanRejection() !== null ? null : this.snap().userMessage ?? this.acceptRefusalMessage(),
  );

  // ---------- Lifecycle ----------

  /** Audit M5, wallet-swap form reset. See transfer.ts for the rationale. */
  private lastSeenOrdinalsAddress: string | null = null;

  constructor() {
    // Bind the orchestrator snapshot to a signal; unsubscribe on destroy.
    this.destroyRef.onDestroy(this.orch.subscribe((s) => this.snap.set(s)));

    // Push the connected wallet (seller identity) into the orchestrator. Accept
    // signs input 0 with the seller's ORDINALS key, so its wallet context is
    // {type, ordinalsAddress, ordinalsPublicKey} (no payment address). setWallet
    // is synchronous here + dedupes internally.
    effect(() => {
      const w = this.connectedWallet();
      this.orch.setWallet(
        w ? { type: w.type, ordinalsAddress: w.ordinalsAddress, ordinalsPublicKey: w.ordinalsPublicKey } : null,
      );
    });

    // When the seller picks a cat from the dropdown, push it to the
    // orchestrator so its validation knows which cat the pasted offer
    // must reference. The seller's payment address auto-fills too,
    // the wallet's ordinals address is the seller's ordinals address,
    // which is where the cat lives and where the funds come back to
    // (per the ord-style offer protocol).
    effect(() => {
      const fromPicker = this.selectedHolding();
      const fromUrl = this.urlCatHolding();
      const wallet = this.walletSignal();
      // Picker takes precedence when the seller has actively picked
      // a cat. The URL-supplied outpoint is the fallback so a one-click
      // accept-link from the buyer doesn't require picking anything, but
      // only after it resolves to a cat the seller actually holds
      // (`urlCatHolding`); a link naming an outpoint this wallet does not
      // hold yields null here, so the expected cat is never set from
      // untrusted link data (audit A14).
      if (fromPicker) {
        this.orch.setExpectedCatUtxo({ txid: fromPicker.txid, vout: fromPicker.vout });
      } else if (fromUrl) {
        this.orch.setExpectedCatUtxo({ txid: fromUrl.txid, vout: fromUrl.vout });
      } else {
        this.orch.setExpectedCatUtxo(null);
      }
      if (wallet) {
        // Seller's "payment" output goes to whichever address the
        // seller wants their BTC. Default to their connected wallet's
        // payment address (the typical case); the buyer's offer
        // builds the seller-payment-output against this address.
        // The setter is branded, `toPaymentAddress` is where we ratify
        // "this is the wallet's payment address, not its ordinals one".
        this.orch.setExpectedSellerPaymentAddress(toPaymentAddress(wallet.paymentAddress));
      }
    });

    // The seller sells the whole coin and the page lists everything on it
    // before the click (CatSatAssets), so the names are the ids the read
    // lists (`namesForWholeCoin`). No read yet, no names: `acceptOffer()`
    // refuses to start without them.
    effect(() => {
      this.orch.setExpectedInscriptionIds(namesForWholeCoin(this.catUtxoContent(), this.expectedCatUtxo()));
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
      this.selectedInscriptionId.set(null);
      this.floorPriceInput.set('');
      // pastedOffer / parsedOffer are owned by the orchestrator's own
      // wallet-change reset (Cat21AcceptOfferOrchestrator).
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

    // Auto-fill from ?offer=…&catTxid=…&catVout=… so a buyer can hand
    // the seller a one-click accept link. The SDK's
    // `parseAcceptOfferQueryParams` is the canonical parser, matches
    // the shape `buildAcceptOfferQueryParams` produces on the make-offer
    // page. Malformed values (bad txid, negative vout) come back null
    // so a tampered URL degrades to the manual-paste flow.
    const parsed = parseAcceptOfferQueryParams(this.route.snapshot.queryParams);
    if (parsed.catOutpoint) {
      this.urlCatOutpoint.set(parsed.catOutpoint);
    }
    if (parsed.offerBase64) {
      // Trimmed as the orchestrator stores it, so `offerFromLink` compares like with like.
      this.linkOffer.set(parsed.offerBase64.trim());
      this.orch.setPastedOffer(parsed.offerBase64);
    }
  }

  // ---------- Commands ----------

  onPasteChange(value: string): void {
    this.orch.setPastedOffer(value);
  }

  onCatPick(inscriptionId: string): void {
    this.selectedInscriptionId.set(inscriptionId || null);
  }

  onFloorPriceChange(value: string): void {
    this.floorPriceInput.set(value);
    const trimmed = value.trim();
    // Empty input = "no floor" = accept any positive offer. Same
    // effect as typing 0. Lets the seller clear the field to lower
    // their minimum without hunting for the 0 key.
    if (trimmed === '') {
      this.orch.setFloorPriceSats(0);
      return;
    }
    const n = Number.parseInt(trimmed, 10);
    if (Number.isFinite(n) && n >= 0) {
      this.orch.setFloorPriceSats(n);
    }
  }

  async onAcceptClick(): Promise<void> {
    // Pass the export/paste bridge unconditionally: injected wallets ignore it,
    // a watch-only (xpub) wallet signs through it. The bridge is
    // Observable-based; the orchestrator wants a Promise, so bridge it. The
    // orchestrator signs+broadcasts internally and updates its snapshot, so
    // there is nothing to bind here.
    try {
      await this.orch.acceptOffer((unsigned) => firstValueFrom(this.psbtBridge.promptForSignedPsbt(unsigned)));
    } catch {
      // Error fields are already populated in the orchestrator snapshot.
    }
  }

  onResetClick(): void {
    this.orch.reset();
    this.selectedInscriptionId.set(null);
    this.floorPriceInput.set('');
    this.holdingsResource.reload();
  }
}

export function rejectionToHuman(reason: Cat21OfferRejectionReason, detail?: string): string {
  switch (reason) {
    case 'malformed-offer-psbt':
      return `The offer isn't a valid PSBT (bad magic bytes, parse failure, or no inputs). ${detail ?? ''}`.trim();
    case 'missing-seller-input':
      return `The offer's input 0 doesn't reference your cat. ${detail ?? ''}`.trim();
    case 'wrong-postage':
      // The cat output value must be at least the dust floor. It is NOT
      // pinned to 546: ord preserves the cat's real UTXO value on the
      // offer's output 0 (see the SDK offer builder / ord `offer create`),
      // so any-size cat is legal as long as it clears dust.
      return `The cat output value is below the dust floor. ${detail ?? ''}`.trim();
    case 'wrong-price':
      return `The seller-payment output is below your floor price. ${detail ?? ''}`.trim();
    case 'wrong-price-exact':
      return `The offer's price doesn't exactly match the expected amount. ${detail ?? ''}`.trim();
    case 'wrong-seller-input-value':
      return `The offer's declared seller-input value doesn't match your cat's on-chain value. ${detail ?? ''}`.trim();
    case 'sighash-not-all':
      return `The offer commits with a sighash other than SIGHASH_ALL, so it is not accepted. ${detail ?? ''}`.trim();
    case 'sighash-flag-byte-not-all':
      return `A signature in the offer uses a sighash flag byte other than SIGHASH_ALL (0x01). ${detail ?? ''}`.trim();
    case 'buyer-input-unsigned':
      return `The buyer hasn't signed all their funding inputs yet. ${detail ?? ''}`.trim();
    case 'missing-seller-payment-output':
      return `The offer's payment output is missing. ${detail ?? ''}`.trim();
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
      return `A buyer signature in the offer doesn't verify against the coin it spends. ${detail ?? ''}`.trim();
    case 'seller-input-signed':
      return `The offer already carries a signature on your cat's input. An offer must leave that input for you to sign. ${detail ?? ''}`.trim();
    default: {
      // Compile-time exhaustiveness: a new Cat21OfferRejectionReason in the
      // SDK fails the build here instead of silently hitting a generic string.
      const unhandled: never = reason;
      return `Rejected: ${String(unhandled)} ${detail ?? ''}`.trim();
    }
  }
}
