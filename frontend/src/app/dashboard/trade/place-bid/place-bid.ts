import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, signal, untracked } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { toSignal } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import { RouterLink } from '@angular/router';
import {
  awaitsClick,
  LEDGER_LABELS,
  expertRequiredListDetails,
  CoinSentenceParts,
  formatSatAmount,
  buildAcceptBidQueryParams,
  CandidateFeeRow,
  CapabilitySupport,
  Cat21CreateBidOrchestrator,
  Cat21Service,
  CatOutpoint,
  CreateBidSnapshot,
  FundingNoticePick,
  UtxoContentScanner,
  WalletCapability,
  WalletService,
  capabilityOf,
  supportsCapability,
  outpointKey,
  parseBidQueryParams,
  toPaymentAddress,
  TxnOutput,
  estimateMakeBidBeforeConnect,
} from 'ordpool-sdk';

import { CatSatAssets } from '../../../shared/cat-sat-assets/cat-sat-assets';
import { namesForWholeCoin } from '../../../shared/coin-names';
import { bitcoinNetwork, cat21Config } from '../../../shared/sdk-tokens';

import { cat21OrchestratorPorts } from '../../../shared/cat21-orchestrator-ports';
import { spentCoinNotice } from '../../../shared/spent-coin-notice';
import { handlePinnedFundingExecuteError } from '../../../shared/funding-execute-errors';
import { coinCarriesCat } from '../../../shared/coin-carries-cat';
import { parseCatOutpointFromParams } from '../../../shared/cat-outpoint-params';
import { DroppedSelectionNotice } from '../../../shared/dropped-selection-notice/dropped-selection-notice';
import { BidError, Cat21BidsService, PersistedCat21Bid, PostBidArgs } from '../../../shared/cat21-bids.service';
import { CatUtxoLookupService } from '../../../shared/cat-utxo-lookup.service';
import { PsbtExportBridgeService } from '../../../shared/psbt-export-bridge/psbt-export-bridge.service';
import { FeesPicker } from '../../../shared/fees-picker/fees-picker';
import { OrdApiService } from '../../../shared/ord-api.service';
import { SingleAddressNote } from '../../../shared/single-address-note/single-address-note';
import { UtxoPicker } from '../../../shared/utxo-picker/utxo-picker';
import { rescanFundingCoin } from '../../../shared/rescan-funding-coin';
import { WalletCapabilityNotice } from '../../../shared/wallet-capability-notice/wallet-capability-notice';
import { WalletConnect } from '../../../shared/wallet-connect/wallet-connect';
import { CostLine, CostRow, transactionRows } from '../../../shared/cost-line/cost-line';
import { FundingNotice } from '../../../shared/funding-notice/funding-notice';
import { InsufficientFundsMessage } from '../../../shared/insufficient-funds/insufficient-funds';
import { refusedCoin } from '../../../shared/refused-coin';
import { CoinListRequest } from '../../../shared/coin-list-request';
import { SentenceCounts } from '../../../shared/sentence-counts/sentence-counts';
import { RequestLeftOpen } from '../../../shared/wallet-waiting-notice/request-left-open';
import { OpenPublish } from '../../../shared/wallet-waiting-notice/open-publish';
import { WalletWaitingNotice } from '../../../shared/wallet-waiting-notice/wallet-waiting-notice';
import { CoinSentence } from '../../../shared/coin-sentence';
import { AddressLink } from '../../../shared/address-link';
import { Money } from '../../../shared/money/money';
import { TypedSatsUsd } from '../../../shared/money/typed-sats-usd';
import { typedPrice, typedPriceError, typedWholeNumber } from '../../../shared/typed-sats';
import { walletHistory } from '../../../shared/wallet-history';

interface PlaceBidDraft {
  catNumberInput: string;
  sellerPaymentAddressInput: string;
  priceSatsInput: string;
}

type LookupState = 'idle' | 'loading' | 'ready' | 'error';

@Component({
  selector: 'app-place-bid',
  templateUrl: './place-bid.html',
  imports: [Money, TypedSatsUsd, CoinSentence, AddressLink, NgTemplateOutlet, SentenceCounts, WalletWaitingNotice, RequestLeftOpen, CatSatAssets, RouterLink, FeesPicker, UtxoPicker, WalletConnect, WalletCapabilityNotice, SingleAddressNote, DroppedSelectionNotice, CostLine, FundingNotice, InsufficientFundsMessage],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PlaceBid {
  private psbtBridge = inject(PsbtExportBridgeService);
  private lookup = inject(CatUtxoLookupService);
  private ordApi = inject(OrdApiService);
  private bidsService = inject(Cat21BidsService);
  private walletService = inject(WalletService);
  private destroyRef = inject(DestroyRef);

  /**
   * Constructed create-bid orchestrator (shared ports; buyer-signing
   * internal). The `inject(..., { optional: true }) ??` prefix is the unit-test
   * seam: in production nothing provides the SDK class, so it resolves to `null`
   * and the real orchestrator is `new`-constructed here (deps `inject`ed inside
   * the fallback, so a spec that provides a drivable stub short-circuits them).
   */
  private orch = inject(Cat21CreateBidOrchestrator, { optional: true })
    ?? ((): Cat21CreateBidOrchestrator => {
      const cfg = inject(cat21Config);
      const scanner = inject(UtxoContentScanner);
      return new Cat21CreateBidOrchestrator(
        // `'derive'` opts create-bid into the asset-to-miner safeguard, same as
        // mint + transfer: when only a coin with NAMED assets covers, a
        // separate-address wallet NOTICEs and proceeds (asset-notice) and a
        // one-address wallet WARNs and blocks (expert-required); a coin whose
        // assets are unnamed or whose content is unknown blocks on every wallet.
        // Share the injected scanner (the DI singleton the picker reads) so the
        // recommendation's any-size force-scan lands in the states$ the picker renders.
        {
          ...cat21OrchestratorPorts(inject(Cat21Service), cfg, inject(bitcoinNetwork), 'derive', scanner),
          history: inject(walletHistory),
        },
      );
    })();
  private scanner = inject(UtxoContentScanner);
  private readonly network = inject(bitcoinNetwork);

  /** Scan / retry one funding coin and re-read through the orchestrator (`rescanFundingCoin`). */
  readonly rescanCoin = (outpoint: string): void => {
    void rescanFundingCoin(this.scanner, this.orch, outpoint);
  };

  private snap = signal<CreateBidSnapshot>(this.orch.getSnapshot());

  /** Everything on the cat's sat; the SDK lets it move as one (CatSatAssets). */
  readonly catUtxoContent = computed(() => this.snap().catUtxoContent);

  /**
   * The sentence before the asset list. The SDK keeps the list on a refused
   * coin: `cat-utxo-refused` carries something away from its first sat, so "on
   * this sat" would be wrong there, and nothing on an `outpoint-spent` coin can
   * still be received.
   */
  readonly satAssetsLead = computed(() =>
    this.snap().failureCode === 'cat-utxo-refused' || this.snap().failureCode === 'outpoint-spent' ? 'On this coin:' : 'You would receive everything on this sat:',
  );

  // ---------- Deep-link prefill (via router withComponentInputBinding) ----------
  //
  // Query params from a "Buy" click on `/cat/:catNumber`.
  // `catNumber` triggers the on-chain lookup automatically; `askPrice`
  // pre-fills the price field; `fromAsk=1` surfaces a banner reminding
  // the buyer they're responding to a seller's advertised price.
  readonly catNumberParam = input<string | undefined>(undefined, { alias: 'catNumber' });
  readonly askPriceParam = input<string | undefined>(undefined, { alias: 'askPrice' });
  readonly fromAskParam = input<string | undefined>(undefined, { alias: 'fromAsk' });
  /**
   * `?payTo=<address>`, the seller's PAYMENT address, forwarded
   * from the ask permalink. Prefills the seller-payment field so
   * the buyer never has to type it. If missing (legacy ask link or
   * a manually-typed URL), the form field stays empty and the buyer
   * is asked to type it. NEVER derived from the cat's on-chain owner
   * lookup, that returns the ordinals address. See SDK HARD RULE.
   */
  readonly payToParam = input<string | undefined>(undefined, { alias: 'payTo' });
  /**
   * `?catTxid=…&catVout=…`, the cat UTXO outpoint the seller's link
   * was minted against (intent-lock). After the on-chain lookup
   * resolves, if the current outpoint doesn't match, the bid is
   * stale (cat has moved since the link was created, someone else
   * already bought/transferred it) and `staleBid()` fires. The
   * form disables and shows the stale banner; the buyer must ask
   * for a fresh link.
   */
  readonly catTxidParam = input<string | undefined>(undefined, { alias: 'catTxid' });
  readonly catVoutParam = input<string | undefined>(undefined, { alias: 'catVout' });

  /** What the seller's link carries, by the SDK's canonical parser; a value it refuses is null. */
  readonly sellerLink = computed(() => parseBidQueryParams({
    catNumber: this.catNumberParam() ?? null,
    askPrice: this.askPriceParam() ?? null,
    fromAsk: this.fromAskParam() ?? null,
    payTo: this.payToParam() ?? null,
  }));

  /** The sentence says that the cat and the price come from the link: the link has to carry both, and the fields still hold them. */
  readonly showRespondingToAskBanner = computed(() => {
    const { catNumber, askSats } = this.sellerLink();
    return catNumber !== null && askSats !== null && this.priceFromLink() && typedWholeNumber(this.draft().catNumberInput) === catNumber;
  });

  /** True only while the field still holds what the link brought. */
  readonly payToFromLink = computed(() => !!this.payToParam() && this.payToParam() === this.draft().sellerPaymentAddressInput);
  readonly priceFromLink = computed(() => !!this.askPriceParam() && this.askPriceParam() === this.draft().priceSatsInput);

  /**
   * Parsed intent-lock outpoint from the URL. Null when either param
   * is missing / malformed. See `catTxidParam` for semantics.
   */
  readonly linkedOutpoint = computed<CatOutpoint | null>(() =>
    parseCatOutpointFromParams(this.catTxidParam(), this.catVoutParam()),
  );

  /**
   * True when the URL brought an intent-lock outpoint AND the on-chain
   * lookup returned a DIFFERENT outpoint. The seller's cat has moved
   * since the link was minted; the bid is void. Form disables +
   * banner surfaces. `false` while the lookup hasn't resolved yet
   * (would misfire before the truth is known).
   */
  readonly staleBid = computed<boolean>(() => {
    const linked = this.linkedOutpoint();
    if (!linked) return false;
    const target = this.targetCat();
    if (!target) return false;
    return target.txid !== linked.txid || target.vout !== linked.vout;
  });

  // ---------- Live state ----------

  /** Connected wallet from WalletService (pushed into the orchestrator via setWallet). */
  readonly connectedWallet = toSignal(this.walletService.connectedWallet$, { initialValue: null });

  /** The matrix capability this page drives; feeds the disabled-action notice. */
  readonly bidCreateCapability = WalletCapability.Cat21BidCreate;

  /**
   * True when a wallet is connected but the matrix marks it Unsupported
   * for creating bids (Alby: its signPsbt can't leave the seller's
   * input 0 unsigned). The template shows the notice instead of the flow.
   */
  readonly walletBlocksBid = computed(() => {
    const w = this.connectedWallet();
    return !!w && capabilityOf(w.type, WalletCapability.Cat21BidCreate).support === CapabilitySupport.Unsupported;
  });

  readonly state = computed(() => this.snap().state);
  /** The wallet is asked to sign: nothing on the page may look like a cancel (`stayWhileWalletIsAsked`). */
  readonly askingWallet = computed(() => this.state() === 'creating' || this.bidPublishState() === 'posting');

  private readonly openPublish = inject(OpenPublish);

  /** The SDK's sentence while the wallet that was asked, for the bid or for its post, is gone and has not answered. */
  readonly requestLeftOpen = computed(() => this.snap().requestLeftOpen ?? this.openPublish.requestLeftOpen());

  /**
   * The SDK's sentence about the last try, for the views that do not show the
   * error line above the button. The SDK clears what does not hold without a
   * wallet. The end of a post is told by `postOutcome`.
   */
  readonly errorWithoutWallet = computed(() =>
    (!this.connectedWallet() || this.walletBlocksBid()) && this.snap().state === 'error' ? this.snap().userMessage : null,
  );

  abandonSignature(): void {
    if (!this.orch.abandonSignature()) this.openPublish.abandon();
  }
  /** The failure in one plain sentence (SDK `describeTxFailure`); the page shows this, never the raw text. */
  readonly userMessage = computed(() => this.snap().userMessage);

  /** Sticky "the coin you picked is gone, confirm again" message on an FSCE
   *  refusal; held here (not the snapshot) because the handler re-reads. */
  readonly fundingReconfirm = signal<CoinSentenceParts | null>(null);
  /** Transient "the preview is catching up, try again" hint: the pin is still
   *  valid (execute ran before the simulation resolved the picked coin). */
  readonly fundingPreviewRetry = signal<string | null>(null);
  readonly bidArtifact = computed(() => this.snap().bid);
  readonly feeRate = computed(() => this.snap().feeRate);
  readonly targetCat = computed(() => this.snap().targetCat);
  /** The SDK's address while the field says the same, else null, as `priceSats`. */
  readonly sellerPaymentAddress = computed(() => {
    const held = this.snap().sellerPaymentAddress;
    return held !== null && held === this.draft().sellerPaymentAddressInput.trim() ? held : null;
  });
  /** The SDK's price while the field says the same, else null: the SDK keeps its last price when the field holds none, and that one is neither shown nor bid. */
  readonly priceSats = computed(() => {
    const typed = typedPrice(this.draft().priceSatsInput);
    return typed !== null && typed === this.snap().priceSats ? typed : null;
  });
  readonly buyerReceiveAddress = computed(() => this.snap().buyerReceiveAddress);

  /**
   * The buyer coin the bid spends: the person's pick while it still covers,
   * the SDK's recommendation otherwise. Read from the snapshot, never matched up
   * locally, so the coin shown is the coin the bid PSBT is built on.
   */
  readonly resolvedFundingUtxo = computed(() => this.snap().resolvedFundingUtxo);

  /**
   * The verdict that goes with `resolvedFundingUtxo`: `scanning` while a
   * recompute is in flight, `null` after a failed one. The CTA proceeds only on
   * `ready` and `asset-notice`.
   */
  readonly resolvedFundingStatus = computed(() => this.snap().resolvedFundingStatus);

  /** Set when the coin the person picked is not the coin the bid spends, with the reason. */
  readonly droppedSelection = computed(() => this.snap().droppedSelection);

  /**
   * The SDK's safe-auto funding recommendation for the buyer's side.
   * `expert-required` means no content-clean coin covers `price + cat
   * value + fee` and the orchestrator refuses to auto-spend the covering
   * one, so it yields no simulation. The template
   * surfaces the funding picker (auto-opened + a warning) in that state
   * so the form isn't silently stuck. `auto`/`scanning`/`insufficient`
   * need no special picker treatment (the picker's own safe auto-pick +
   * the insufficient message cover them). Its `candidates` are lifted to a
   * `TxnOutput`-superset (status + bucket), so they feed the UtxoPicker directly.
   */
  readonly buyerFundingRecommendation = computed(() => this.snap().fundingRecommendation);

  /** Live buyer-funding-UTXO list for the picker = the recommendation's candidates. */
  readonly fundingUtxos = computed<readonly TxnOutput[]>(() => this.buyerFundingRecommendation().candidates);

  /** The create-bid simulation (buyer funding coin + fee + change), or null. */
  readonly simulation = computed(() => this.snap().simulation);

  /** No content-clean coin covers `price + cat value + fee` at this rate. */
  readonly insufficient = computed(() => this.buyerFundingRecommendation().status === 'insufficient');

  /** What the SDK tells when no coin pays: its sentence with the amount and the address, else null. Its amount is the bid's, so there is none while the fields make no bid. */
  readonly insufficientFunds = computed(() => (this.fieldProblem() === null ? this.snap().insufficientFunds : null));

  /** The assets behind every count in the SDK's `userMessage`, listed beside it. */
  readonly userMessageCounts = computed(() => this.snap().userMessageCounts);

  readonly buyerFundingExpertRequired = computed(
    () => this.buyerFundingRecommendation().status === 'expert-required',
  );

  /**
   * Why the SDK blocks (`expertRequiredCause`), null unless `expert-required`.
   * The warning copy branches on it: `named-assets` names what the covering
   * coin carries (a one-address wallet), `unnamed-assets` says the scan found
   * assets it could not name, `unknown-content` says the covering coins could
   * not be checked.
   */
  readonly buyerExpertCause = computed(() => refusedCoin(this.buyerFundingRecommendation()).cause);

  /** The coin the SDK refuses to spend, which the notice describes while none is chosen (`refusedCoin`). */
  readonly buyerExpertCoin = computed(() => refusedCoin(this.buyerFundingRecommendation()).coin);

  /**
   * `asset-notice`: no clean coin covers, but a coin whose assets the scan
   * NAMED does AND the wallet keeps a SEPARATE payment address, so the SDK
   * auto-selects that coin and we INFORM rather than block (the asset-to-miner
   * ruling). CTA stays enabled; the obligation is to NAME what sits on the coin
   * before the click. The recommended coin can itself over-pay here
   * (dirty-branch best-fit against the requirement): that ★+over-pay pair is
   * intended, rendered by the picker.
   */
  readonly buyerAssetNotice = computed(() => this.buyerFundingRecommendation().status === 'asset-notice');

  /**
   * The coin the notice above the button names: the coin the bid SPENDS
   * (`resolvedFundingUtxo`), whenever it is not clean (`spentCoinNotice`). It
   * covers the SDK's asset-notice choice, a deliberate pick while a clean coin
   * covers, and a deliberate pick on expert-required. While it is set, the
   * expert-required warning about the recommended coin stays away: that coin
   * is not the one spent.
   */
  readonly buyerSpentNotice = computed<FundingNoticePick | null>(() => spentCoinNotice(this.resolvedFundingUtxo()));

  /** Per-coin fee for the picker's fee column, keyed by `outpointKey`, from the
   *  snapshot's `candidateFees`. Present on every status where a picker renders. */
  readonly feeByOutpoint = computed<ReadonlyMap<string, CandidateFeeRow>>(
    () => new Map(this.snap().candidateFees.map((f) => [outpointKey(f), f])),
  );

  /** Scan floor: coins below the funding requirement can't fund the bid, so
   *  the picker skips scanning them. */
  readonly fundingRequirementSats = computed(() => this.snap().fundingRequirementSats);


  /**
   * What the seller actually receives if this bid is accepted: the
   * asking price PLUS the cat's own UTXO value. Ordinal theory keeps the
   * cat's sats with the cat, so ord's offer accounting routes
   * `priceSats + sellerInput.value` to the seller's payment output (see
   * the SDK bid builder and ord `wallet offer create`; output 1 =
   * `amount + postage`). Never assumes 546; the cat rides any-size UTXO
   * and `targetCat().value` is its real on-chain value. Null until both
   * the price and the cat lookup have resolved.
   */
  readonly sellerReceivesSats = computed<{ totalSats: number; bidSats: number; catSats: number } | null>(() => {
    const price = this.priceSats();
    const target = this.targetCat();
    if (price === null || !target) return null;
    return { totalSats: price + target.value, bidSats: price, catSats: target.value };
  });

  /**
   * The coin list opens by itself on `expert-required` and on a replaced pick;
   * otherwise when the person asks ("Change" in the cost line, or the notice's
   * action). On asset-notice it stays closed: the notice names the coin.
   */
  protected readonly coinList = new CoinListRequest();
  readonly coinListOpen = computed(() => this.buyerFundingExpertRequired() || !!this.droppedSelection() || this.coinList.requested());
  readonly openCoinList = this.coinList.open;
  /** The muted line over the list on expert-required while no coin is chosen, the SDK's words for how to go on, with the assets behind a count (expertRequiredListDetails). */
  readonly expertListLine = computed(() => (this.resolvedFundingUtxo() ? null : expertRequiredListDetails(this.buyerFundingRecommendation())));

  /**
   * The cost line: the buyer funds the price, the sats the cat sits on (they
   * go to the seller with the price, as ord's offers do) and the fee.
   */
  readonly bidCost = computed<{ totalSats: number; vsize: number; rows: CostRow[] } | null>(() => {
    const sim = this.simulation();
    const seller = this.sellerReceivesSats();
    if (!sim || !seller || !this.sellerPaymentAddress()) return null;
    const funding = this.resolvedFundingUtxo();
    return {
      totalSats: seller.totalSats + sim.feeSats,
      vsize: sim.vsize,
      rows: [
        { label: LEDGER_LABELS.price, sats: seller.bidSats },
        // The buyer pays the value of the coin the seller's cat sits on and
        // receives it with the cat (ord's offers).
        { label: LEDGER_LABELS.catSatsWithCat, sats: seller.catSats },
        ...transactionRows(sim, this.feeByOutpoint(), funding),
      ],
    };
  });

  /**
   * The cost line before a wallet is connected: the SDK's pre-connect estimate
   * (`estimateMakeBidBeforeConnect`, the shared pre-connect wallet as the
   * buyer) for the price and the coin the looked-up cat sits on, at the held
   * fee rate, so the price shows before the connect button. Null until the
   * price and the cat are known, and once a wallet is connected, where
   * `bidCost` carries the person's own coin.
   */
  readonly preConnectCost = computed<{ totalSats: number; vsize: number; rows: CostRow[] } | null>(() => {
    const rate = this.feeRate();
    const price = this.priceSats();
    const target = this.targetCat();
    if (this.connectedWallet() || rate === null || !(rate > 0) || price === null || !(price > 0) || !target) return null;
    const est = estimateMakeBidBeforeConnect({ feeRatePerVbyte: rate, network: this.network, priceSats: price, catValueSats: target.value });
    return {
      totalSats: est.totalSats,
      vsize: est.vsize,
      rows: [
        { label: LEDGER_LABELS.price, sats: est.priceSats },
        { label: LEDGER_LABELS.catSatsWithCat, sats: est.catValueSats },
        { label: LEDGER_LABELS.networkFee, sats: est.networkFeeSats, vsize: est.vsize },
      ],
    };
  });

  /** Sats in the family's money shape, the same grouping as the cost line. */
  readonly formatSatAmount = formatSatAmount;

  // ---------- Local form state ----------

  readonly draft = signal<PlaceBidDraft>({
    catNumberInput: '',
    sellerPaymentAddressInput: '',
    priceSatsInput: '',
  });

  readonly priceError = computed(() => typedPriceError(this.draft().priceSatsInput));
  /** The address field holds text that is no Bitcoin address. */
  readonly payToMalformed = signal(false);

  /** State of the cat-number → on-chain location lookup. */
  readonly lookupState = signal<LookupState>('idle');
  readonly lookupError = signal<string | null>(null);
  readonly resolvedSellerAddress = signal<string | null>(null);

  /** False while the fee field shows the SDK's message (FeesPicker.feeRateValidChange); the action waits for a usable rate. */
  readonly feeRateValid = signal(true);

  /** From the click until the wallet is asked: the SDK reads the coins again first. */
  readonly building = signal(false);
  /** The bid is made of the fields as they were at the click, so they stay until the wallet has answered. */
  readonly fieldsHeld = computed(() => this.building() || this.state() === 'creating');

  /** The coin of the looked-up cat, as last read, does not carry that cat. */
  readonly catNotOnCoin = computed(() => {
    const target = this.targetCat();
    return !!target && coinCarriesCat(this.catUtxoContent(), target, target.catNumber) === false;
  });

  /** Why the fields make no bid yet, above the button; null once they do. */
  readonly fieldProblem = computed<string | null>(() => {
    const { sellerPaymentAddressInput, priceSatsInput } = this.draft();
    const target = this.targetCat();
    if (!target) return this.lookupState() === 'loading' ? 'Looking up the cat…' : 'Enter a cat number and look it up.';
    if (this.catNotOnCoin()) return `Cat\u00a0#${target.catNumber} is not on the coin we found. Look it up again.`;
    if (!sellerPaymentAddressInput.trim()) return "Enter the seller's payment address.";
    if (this.payToMalformed()) return "The seller's payment address is not a Bitcoin address.";
    if (!priceSatsInput.trim()) return 'Enter your bid.';
    return this.priceError();
  });

  readonly canCreateBid = computed(() => {
    if (this.building()) return false;
    if (!this.feeRateValid()) return false;
    if (!awaitsClick(this.snap())) return false;
    // The post of the last bid may still wait for the wallet while the form is
    // back (the wallet was disconnected and connected again): one request at a time.
    if (this.askingWallet()) return false;
    // The preview belongs to the current inputs; the SDK refuses otherwise.
    if (!this.snap().previewUpToDate) return false;
    // Intent-lock check: if the URL pinned a specific cat UTXO and
    // the on-chain lookup returned a different one, the seller has
    // already moved the cat (sold/transferred). Refuse to build a
    // PSBT against a UTXO that no longer represents the seller's
    // consent.
    if (this.staleBid()) return false;
    // The bid pays for the cat with this number, so the coin has to carry it.
    const target = this.targetCat();
    if (!target || !coinCarriesCat(this.catUtxoContent(), target, target.catNumber)) return false;
    // The bid names everything on the seller's coin; the SDK refuses a bid without the names.
    if (!this.snap().expectedInscriptionIds) return false;
    // The price, "Paid to" and the warning about another payee stand on the page with the cost: no bid without them.
    if (!this.bidCost()) return false;
    if (!this.feeRate()) return false;
    const status = this.resolvedFundingStatus();
    return !!this.resolvedFundingUtxo() && (status === 'ready' || status === 'asset-notice');
  });

  /**
   * Direct link the buyer hands the seller; auto-fills the accept page.
   * Includes the cat outpoint the bid targets (`catTxid` + `catVout`)
   * so the seller doesn't have to manually pick from the dropdown,
   * the accept-page's `urlCatOutpoint` fallback picks it up.
   */
  readonly shareableUrl = computed<string | null>(() => {
    const art = this.bidArtifact();
    if (!art) return null;
    const target = this.targetCat();
    // `buildAcceptBidQueryParams` treats `catOutpoint` as optional,
    // pass undefined when the seller hasn't locked the outpoint yet
    // and the accept page falls back to its own cat-picker. When set,
    // the seller gets a true one-click accept.
    const params = buildAcceptBidQueryParams({
      bidBase64: art.base64,
      catOutpoint: target ? { txid: target.txid, vout: target.vout } : undefined,
    });
    const query = new URLSearchParams(params).toString();
    return `${window.location.origin}/dashboard/trade/accept?${query}`;
  });

  /** Audit M5, wallet-swap form reset. See transfer.ts for the rationale. */
  private lastSeenAddresses: string | null = null;

  /**
   * The link the form is filled from. The reset below clears it, so the
   * same link fills the emptied form again.
   */
  private prefilledFor: ReturnType<typeof parseBidQueryParams> | null = null;

  constructor() {
    // Bind the orchestrator snapshot to a signal; unsubscribe on destroy.
    this.destroyRef.onDestroy(this.orch.subscribe((s) => {
      this.snap.set(s);
      if (s.state === 'creating') this.building.set(false); // from here the SDK's state holds the fields
    }));

    // Push the connected wallet into the orchestrator (it fetches funding UTXOs,
    // recomputes, and seeds buyerReceiveAddress from the ordinals address). Async.
    effect(() => {
      const w = this.connectedWallet();
      void this.orch.setWallet(
        w
          ? {
              type: w.type,
              ordinalsAddress: w.ordinalsAddress,
              paymentAddress: w.paymentAddress,
              paymentPublicKey: w.paymentPublicKey,
            }
          : null,
      );
    });

    // The bid buys the whole coin and the page lists everything on it before
    // the click (CatSatAssets), so the bid names what the preview lists
    // (`namesForWholeCoin`, only while that read is of the current target).
    // The first preview runs without names and only lists the coin; with the
    // names the SDK applies the accept rule the seller will apply.
    effect(() => {
      this.orch.setExpectedNames(namesForWholeCoin(this.catUtxoContent(), this.snap().targetCat));
    });

    // Wallet-swap form reset (audit M5).
    effect(() => {
      const w = this.connectedWallet();
      const current = w ? `${w.ordinalsAddress} ${w.paymentAddress}` : null;
      if (this.lastSeenAddresses === null) {
        this.lastSeenAddresses = current;
        // The SDK drops the cat, the price and the address with every new
        // wallet; the form still shows them, so it hands them over again.
        if (current !== null) untracked(() => this.handOverDraft());
        return;
      }
      if (this.lastSeenAddresses === current) return;
      this.lastSeenAddresses = current;
      // Wallet swapped, clear local form fields the orchestrator doesn't own.
      this.resetDraftAndLookup();
      this.lookupRequestId++; // invalidate any in-flight response
      this.prefilledFor = null; // allow the query-param prefill to run again for the new wallet
    });

    // Prefill from the seller's link, with or without a wallet, through the
    // same handlers as typing. Once per link, and again after the form was
    // emptied, so an edit by the person is never overwritten.
    effect(() => {
      const link = this.sellerLink();
      this.connectedWallet(); // a wallet swap or a disconnect emptied the form: fill it again
      if (link.catNumber === null || this.prefilledFor === link) return;
      this.prefilledFor = link;
      const [askPrice, payTo] = [this.askPriceParam(), this.payToParam()];
      untracked(() => {
        this.draft.update((d) => ({ ...d, catNumberInput: String(link.catNumber) }));
        this.onLookupCatClick();
        // As the link has them: the fields refuse what is no price and no address, and say so.
        if (askPrice) this.onPriceSatsChange(askPrice);
        // The link is the only correct source for this value besides typing,
        // see SDK HARD RULE "Never derive a payment address from an on-chain lookup".
        if (payTo) this.onSellerPaymentAddressChange(payTo);
      });
    });
  }

  // ---------- Commands ----------

  /**
   * Request-id token for the in-flight lookup. When the user edits the
   * input mid-flight, we bump this counter, late-arriving responses
   * for the OLD request find their token doesn't match and silently
   * drop. Audit finding H3.
   */
  private lookupRequestId = 0;

  /**
   * Look up the cat by number against cat21-indexer + ord. Auto-fills:
   *   - the orchestrator's `targetCat` (txid, vout, value, scriptPubKey)
   *   - the seller-payment-address input (the cat's current owner)
   *
   * Idempotent, re-running with the same number rebuilds against the
   * latest on-chain state.
   */
  onLookupCatClick(): void {
    const raw = this.draft().catNumberInput.trim();
    const n = typedWholeNumber(raw);
    if (n === null) {
      this.lookupError.set('Enter the cat number in digits only.');
      this.lookupState.set('error');
      return;
    }
    // Bump the request token; any in-flight response with a stale token
    // will land in next() below and be dropped without touching state.
    const myToken = ++this.lookupRequestId;
    this.lookupState.set('loading');
    this.lookupError.set(null);
    this.orch.setTargetCat(null);
    this.resolvedSellerAddress.set(null);
    this.lookup.getTargetByNumber(n).subscribe({
      next: (result) => {
        if (myToken !== this.lookupRequestId) return; // stale response
        if (!result) {
          this.lookupError.set('Cat not found on ord, OR ord vs electrs disagree on the seller address (potential oracle inconsistency).');
          this.lookupState.set('error');
          return;
        }
        this.orch.setTargetCat(result.target);
        // `result.sellerAddress` is the cat's on-chain owner, the
        // seller's ORDINALS address (that's where cats live per
        // ordinal theory). It is NEVER the right value for the
        // seller's PAYMENT address. Surface it as a display-only
        // "current owner" hint; the payment address must come from
        // the seller (via the URL's `payTo` param or the buyer typing
        // it in). See SDK HARD RULE "Never derive a payment address
        // from an on-chain lookup".
        this.resolvedSellerAddress.set(result.sellerAddress);
        this.lookupState.set('ready');
      },
      error: (err: unknown) => {
        if (myToken !== this.lookupRequestId) return; // stale error
        const msg = err instanceof Error ? err.message : String(err);
        this.lookupError.set(`Lookup failed: ${msg}`);
        this.lookupState.set('error');
      },
    });
  }

  onCatNumberChange(value: string): void {
    this.draft.update((d) => ({ ...d, catNumberInput: value }));
    // Any edit invalidates the previous lookup result, bump the token
    // so a late-arriving in-flight response can't poison the state.
    // Audit H3.
    this.lookupRequestId++;
    this.lookupState.set('idle');
    this.lookupError.set(null);
    this.resolvedSellerAddress.set(null);
    this.orch.setTargetCat(null);
  }

  onSellerPaymentAddressChange(value: string): void {
    this.draft.update((d) => ({ ...d, sellerPaymentAddressInput: value }));
    // Buyer typed this into the form, the toPaymentAddress cast
    // runs assertShape, so an obviously-bad string throws before it
    // reaches the orchestrator. Empty / whitespace → clear the field.
    this.payToMalformed.set(false);
    const trimmed = value.trim();
    if (!trimmed) {
      this.orch.setSellerPaymentAddress(null);
      return;
    }
    try {
      this.orch.setSellerPaymentAddress(toPaymentAddress(trimmed));
    } catch {
      // Never keep the address from before the edit: the bid would pay
      // somewhere else than the field shows.
      this.payToMalformed.set(true);
      this.orch.setSellerPaymentAddress(null);
    }
  }

  onPriceSatsChange(value: string): void {
    this.draft.update((d) => ({ ...d, priceSatsInput: value }));
    const sats = typedPrice(value);
    if (sats !== null) this.orch.setPriceSats(sats);
  }

  /** Give the SDK what the form shows. */
  private handOverDraft(): void {
    const { catNumberInput, priceSatsInput, sellerPaymentAddressInput } = this.draft();
    if (catNumberInput.trim() && this.lookupState() !== 'idle') this.onLookupCatClick();
    if (priceSatsInput.trim()) this.onPriceSatsChange(priceSatsInput);
    if (sellerPaymentAddressInput.trim()) this.onSellerPaymentAddressChange(sellerPaymentAddressInput);
  }

  async onCreateBidClick(): Promise<void> {
    // The SDK builds the bid from its own copy of the fields, read in this same
    // tick. Whatever the button allowed, a copy that differs from what the
    // fields show is never put before the wallet.
    if (this.fieldProblem() !== null || this.priceSats() === null || this.sellerPaymentAddress() === null) return;
    // No orchestrator setter between the click and the call below: any setter
    // (even the same fee rate again) marks the preview stale and the SDK
    // refuses the call as preview-stale. The button is gated on the preview
    // instead (can*, previewUpToDate and 'scanning').
    // Pass the export/paste bridge unconditionally: injected wallets
    // ignore it, a watch-only (xpub) wallet signs through it. Label the
    // bridge's primary button "Build the bid": create-bid returns a
    // partial-signed artifact, it does NOT broadcast (unlike mint /
    // transfer / accept, which keep the default "Broadcast" copy). The
    // bridge is Observable-based; the orchestrator wants a Promise, so
    // bridge it. The orchestrator buyer-signs internally and updates its
    // snapshot, so there is nothing to bind here.
    this.fundingReconfirm.set(null);
    this.fundingPreviewRetry.set(null);
    this.resetPublish();
    const prompt = this.psbtBridge.promptForSignedPsbtWithLabel('Build the bid');
    this.building.set(true);
    try {
      await this.orch.createBid((unsigned) => firstValueFrom(prompt(unsigned)));
    } catch (err) {
      // The pinned coin dropped (release the pin, re-read, confirm again) or the
      // preview is still catching up to a valid pin (keep it, retry). Both are
      // caught before anything is signed.
      if (handlePinnedFundingExecuteError(err, this.orch, this.fundingReconfirm, this.fundingPreviewRetry)) {
        return;
      }
      // Otherwise a sign failure lands in the snapshot (state 'error',
      // errorMessage), which the error line renders. A FundingBlockedError is
      // thrown before the snapshot changes, and only while its
      // fundingRecommendation is `expert-required`: the expert-required warning
      // already renders that recommendation's cause and named assets, the same
      // facts the error carries, and the CTA is disabled.
    } finally {
      this.building.set(false);
    }
  }

  /** "Copied!" flash state per Copy button (two-second timer). */
  readonly copiedUrl = signal(false);
  readonly copiedPsbt = signal(false);
  private copiedResetTimer: ReturnType<typeof setTimeout> | undefined;

  onCopyArtifactClick(): void {
    const art = this.bidArtifact();
    if (!art) return;
    navigator.clipboard?.writeText(art.base64).then(
      () => this.flashCopied(this.copiedPsbt),
      () => undefined,
    );
  }

  onCopyShareableUrlClick(): void {
    const url = this.shareableUrl();
    if (!url) return;
    navigator.clipboard?.writeText(url).then(
      () => this.flashCopied(this.copiedUrl),
      () => undefined,
    );
  }

  private flashCopied(target: typeof this.copiedUrl): void {
    // Only one of the two flashes at a time, if the user clicked the
    // other Copy button while the first was still lit, reset both
    // before lighting the new one.
    this.copiedUrl.set(false);
    this.copiedPsbt.set(false);
    target.set(true);
    if (this.copiedResetTimer !== undefined) clearTimeout(this.copiedResetTimer);
    this.copiedResetTimer = setTimeout(() => target.set(false), 2_000);
  }

  onResetClick(): void {
    this.orch.reset();
    this.resetDraftAndLookup();
    this.resetPublish();
  }

  /**
   * Clear the draft form fields and the seller-lookup state. Shared by the
   * wallet-swap reset effect and the manual reset button; the publish-state
   * fields are cleared only by the reset button.
   */
  private resetDraftAndLookup(): void {
    this.draft.set({
      catNumberInput: '',
      sellerPaymentAddressInput: '',
      priceSatsInput: '',
    });
    this.payToMalformed.set(false);
    this.lookupState.set('idle');
    this.lookupError.set(null);
    this.resolvedSellerAddress.set(null);
  }

  // ---------- Publish to the CAT-21 orderbook (X.5) ----------
  //
  // Once the bid PSBT is built + buyer-signed, the buyer can EITHER
  // send it privately to the seller (Copy PSBT / Copy shareable URL)
  // OR post it to the orderbook so any current owner of the cat's
  // UTXO can accept + broadcast. Same PSBT bytes, different transport.

  /**
   * `idle`, bid built, nothing posted yet.
   * `fetching-bundle`, calling ordApi.getCatsAtOutput before POST.
   * `posting`, HTTP POST in flight.
   * `success`, bid persisted on the orderbook.
   * `error`, see `bidPublishError` for the code + detail.
   */
  readonly bidPublishState = signal<'idle' | 'fetching-bundle' | 'posting' | 'success' | 'error'>('idle');
  readonly bidPublishError = signal<BidError | null>(null);
  readonly bidPublishedRow = signal<PersistedCat21Bid | null>(null);

  /**
   * Whether the connected wallet can produce a BIP-322 message signature,
   * per the SDK capability matrix (not a hardcoded wallet list). Posting a bid
   * to the orderbook mints a session token via signMessage, so a wallet without
   * it (watch-only xpub, or an injected wallet the matrix marks Unsupported for
   * SignMessage) cannot post. Mirrors details.ts's orderbook opt-in gate.
   */
  readonly walletCanSignMessage = computed<boolean>(() => {
    const w = this.connectedWallet();
    return !!w && supportsCapability(w.type, WalletCapability.SignMessage);
  });

  /** Show the "Post to the orderbook" button only with an artifact, a target, and a
   *  signMessage-capable wallet (posting needs a session token it can't mint). */
  readonly canPostToOrderbook = computed<boolean>(() => {
    if (!this.bidArtifact()) return false;
    const target = this.targetCat();
    if (!target) return false;
    if (!this.walletCanSignMessage()) return false;
    if (this.bidPublishState() === 'posting' || this.bidPublishState() === 'fetching-bundle') return false;
    return true;
  });

  /** The next bid starts without what became of the last one's post. */
  private resetPublish(): void {
    this.bidPublishState.set('idle');
    this.bidPublishError.set(null);
    this.bidPublishedRow.set(null);
  }

  onPostToOrderbookClick(): void {
    const art = this.bidArtifact();
    const target = this.targetCat();
    const wallet = this.connectedWallet();
    const priceSats = this.priceSats();
    const sellerPay = this.sellerPaymentAddress();
    const buyerReceive = this.buyerReceiveAddress();
    if (!art || !target || !wallet || priceSats === null || !sellerPay || !buyerReceive) {
      // canPostToOrderbook shouldn't have let us get here, but fail
      // closed if something disappears mid-click.
      this.bidPublishState.set('error');
      this.bidPublishError.set({
        code: 'network-error',
        detail: 'Missing bid state. Rebuild the bid and try again.',
      });
      return;
    }

    this.bidPublishState.set('fetching-bundle');
    this.bidPublishError.set(null);
    this.bidPublishedRow.set(null);
    this.ordApi.getCatsAtOutput(target.txid, target.vout).subscribe({
      next: (cats) => {
        if (cats === null) {
          this.bidPublishState.set('error');
          this.bidPublishError.set({
            code: 'cat-not-found',
            detail:
              `cat21-ord does not know UTXO ${target.txid}:${target.vout} (already spent, or not ` +
              'indexed yet). Rebuild the bid against the current outpoint.',
          });
          return;
        }
        if (!cats.includes(target.catNumber)) {
          this.bidPublishState.set('error');
          this.bidPublishError.set({
            code: 'cats-bundle-drift',
            detail:
              `Cat #${target.catNumber} is no longer on this UTXO: ord reports ` +
              `[${cats.join(',')}]. Rebuild the bid against the current outpoint.`,
          });
          return;
        }
        const bidArgs: PostBidArgs = {
          catTxid: target.txid,
          catVout: target.vout,
          cats,
          headlineCatNumber: target.catNumber,
          bidSats: priceSats,
          buyerOrdinalsAddress: buyerReceive,
          buyerPaymentAddress: wallet.paymentAddress,
          sellerPaymentAddress: sellerPay,
          psbtBase64: art.base64,
        };
        this.bidPublishState.set('posting');
        this.bidsService.postBid(bidArgs).subscribe({
          next: (row) => {
            this.bidPublishedRow.set(row);
            this.bidPublishState.set('success');
          },
          error: (err: BidError) => {
            this.bidPublishState.set('error');
            this.bidPublishError.set(err);
          },
        });
      },
      error: (err) => {
        this.bidPublishState.set('error');
        this.bidPublishError.set({
          code: 'ord-lookup-failed',
          detail: `Couldn't fetch cats on this UTXO: ${err instanceof Error ? err.message : String(err)}`,
        });
      },
    });
  }

  /** FeesPicker's feeRateChange forwarded into the create-bid orchestrator. */
  onFeeRateChange(rate: number): void {
    this.orch.setFeeRate(rate);
  }

  /** UtxoPicker's selectionChange forwarded into the create-bid orchestrator. */
  onFundingUtxoSelectionChange(utxo: TxnOutput): void {
    this.fundingReconfirm.set(null);
    this.fundingPreviewRetry.set(null);
    this.orch.setSelectedFundingUtxo(utxo);
  }
}
