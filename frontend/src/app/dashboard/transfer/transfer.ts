import { NgOptimizedImage, NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { EMPTY, Observable, catchError, defer, firstValueFrom, map, of, switchMap } from 'rxjs';
import * as btc from '@scure/btc-signer';
import {
  awaitsClick,
  LEDGER_LABELS,
  OUTPOINT_SPENT_SENTENCES,
  expertRequiredListDetails,
  CoinSentenceParts,
  formatSatAmount,
  CandidateFeeRow,
  Cat21Holding,
  CatOutpoint,
  CatUtxoContent,
  Cat21Service,
  Cat21TransferOrchestrator,
  TransferSnapshot,
  TxnOutput,
  FundingNoticePick,
  UtxoContentScanner,
  WalletCapability,
  WalletService,
  estimateTransferBeforeConnect,
  outpointKey,
  parseTransferQueryParams,
  toScureNetwork,
} from 'ordpool-sdk';

import { catImageLoader } from '../../shared/cat-image-loader';
import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';

import { cat21OrchestratorPorts } from '../../shared/cat21-orchestrator-ports';
import { changedCat, coinCarriesCat } from '../../shared/coin-carries-cat';
import { spentCoinNotice } from '../../shared/spent-coin-notice';
import { handlePinnedFundingExecuteError } from '../../shared/funding-execute-errors';
import { FeesPicker } from '../../shared/fees-picker/fees-picker';
import { DroppedSelectionNotice } from '../../shared/dropped-selection-notice/dropped-selection-notice';
import { PsbtExportBridgeService } from '../../shared/psbt-export-bridge/psbt-export-bridge.service';
import { UtxoPicker } from '../../shared/utxo-picker/utxo-picker';
import { rescanFundingCoin } from '../../shared/rescan-funding-coin';
import { WalletConnect } from '../../shared/wallet-connect/wallet-connect';
import { CatUtxoLookupService } from '../../shared/cat-utxo-lookup.service';
import { rxResourceFixed } from '../../shared/rx-resource-fixed';
import { CatSatAssets } from '../../shared/cat-sat-assets/cat-sat-assets';
import { ShortenString } from '../../shared/shorten-string';
import { CostLine, CostRow, transactionRows } from '../../shared/cost-line/cost-line';
import { AssetConsent, CatCoinConsent } from '../../shared/asset-consent/asset-consent';
import { LandingInfo } from '../../shared/landing-info/landing-info';
import { FundingNotice } from '../../shared/funding-notice/funding-notice';
import { InsufficientFundsMessage } from '../../shared/insufficient-funds/insufficient-funds';
import { refusedCoin } from '../../shared/refused-coin';
import { CoinListRequest } from '../../shared/coin-list-request';
import { OrdAddressNotice } from '../../shared/ord-address-notice/ord-address-notice';
import { SentenceCounts } from '../../shared/sentence-counts/sentence-counts';
import { WalletAsk } from '../../shared/wallet-waiting-notice/wallet-ask';
import { RequestLeftOpen } from '../../shared/wallet-waiting-notice/request-left-open';
import { WalletWaitingNotice } from '../../shared/wallet-waiting-notice/wallet-waiting-notice';
import { CoinSentence } from '../../shared/coin-sentence';
import { UnsureSend, UnsureSendNotice } from '../../shared/unsure-send/unsure-send';
import { OutpointLink } from '../../shared/outpoint-link';
import { openSends, OpenSendsService } from '../../shared/open-sends/open-sends.service';
import { walletHistory } from '../../shared/wallet-history';

const TXID_RE = /^[0-9a-f]{64}$/i;

/** The coin a link names, on this wallet's address, with the SDK's read of it; `content` is null when the read failed. */
interface LinkedCoin {
  coin: CatOutpoint & { value: number };
  content: CatUtxoContent | null;
}

@Component({
  selector: 'app-transfer',
  templateUrl: './transfer.html',
  providers: [catImageLoader],
  imports: [NgOptimizedImage, NgTemplateOutlet, RouterLink, CoinSentence, UnsureSendNotice, OutpointLink, SentenceCounts, WalletWaitingNotice, RequestLeftOpen, CatSatAssets, FeesPicker, UtxoPicker, WalletConnect, DroppedSelectionNotice, ShortenString, CostLine, FundingNotice, InsufficientFundsMessage, OrdAddressNotice, AssetConsent, LandingInfo],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Transfer {
  private psbtBridge = inject(PsbtExportBridgeService);
  private lookup = inject(CatUtxoLookupService);
  private walletService = inject(WalletService);
  private cat21 = inject(Cat21Service);
  private config = inject(cat21Config);
  private network = inject(bitcoinNetwork);
  private scanner = inject(UtxoContentScanner);
  private destroyRef = inject(DestroyRef);

  /**
   * Constructed transfer orchestrator (shared ports; signing internal). The
   * `inject(..., { optional: true }) ??` prefix is the unit-test seam, as on
   * mint and place-bid: in production nothing provides the SDK class, so the
   * real orchestrator is `new`-constructed here; a spec provides one built on
   * faked ports.
   */
  private orch = inject(Cat21TransferOrchestrator, { optional: true })
    ?? new Cat21TransferOrchestrator(
      // `'derive'` opts transfer into the asset-to-miner safeguard, same as
      // mint: when only a coin with NAMED assets covers the fee, a
      // separate-address wallet NOTICEs and proceeds (asset-notice) and a
      // one-address wallet WARNs and blocks (expert-required); a coin whose
      // assets are unnamed or whose content is unknown blocks on every wallet.
      // The orchestrator resolves the topology from the wallet context it holds.
      // Share the injected scanner (the DI singleton the picker reads) so the
      // recommendation's any-size force-scan lands in the states$ the picker renders.
      inject(WalletAsk).markSending({
        ...cat21OrchestratorPorts(this.cat21, this.config, this.network, 'derive', this.scanner),
        history: inject(walletHistory),
        openSends: inject(openSends),
      }),
    );
  /** Scan / retry one funding coin and re-read through the orchestrator (`rescanFundingCoin`). */
  readonly rescanCoin = (outpoint: string): void => {
    void rescanFundingCoin(this.scanner, this.orch, outpoint);
  };

  /** The transfer that may have gone out without a clear answer; while it is open no second one can be signed. */
  readonly unsure = new UnsureSend();

  private readonly openSends = inject(OpenSendsService);
  /** This page already sent the chosen cat, or may have. Both transactions spend the cat's coin, so only one can go through. */
  readonly catAlreadySent = computed(() => {
    const coin = this.catUtxo();
    return coin !== null && this.openSends.spends(coin);
  });

  private snap = signal<TransferSnapshot>(this.orch.getSnapshot());

  /**
   * Everything on the cat's coin (CatSatAssets). What sits on another sat of
   * it moves too: to an own address as it is, to anyone else once the person
   * confirmed it. So the page speaks of the coin, not of the sat.
   */
  readonly catUtxoContent = computed(() => this.snap().catUtxoContent);

  readonly txLinkBase = 'https://ordpool.space/tx/';

  /**
   * Action-scopes the connect picker to wallets that can transfer, so an
   * incapable wallet (Alby) is never offered here, same treatment the
   * place-bid / accept-bid pickers already use for their capabilities.
   */
  readonly transferCapability = WalletCapability.Cat21Transfer;

  /**
   * Query param `?catNumber=<n>` from a "Send" click on
   * `/cat/:catNumber`. The indexer says which cat has that number
   * ({@link linkCatResource}). On its own it pre-selects that cat in the
   * picker once the connected wallet's holdings resolve; a cat the wallet
   * doesn't hold selects nothing. Beside an outpoint the cat has to be on
   * that coin.
   */
  readonly catNumberParam = input<string | string[] | undefined>(undefined, { alias: 'catNumber' });

  /**
   * Query params `?catTxid=<txid>&catVout=<n>` beside a `catNumber`, direct
   * override for the picker: skip the ord-driven holdings lookup and use them
   * as the cat UTXO. Without a number they choose nothing, because a coin can
   * carry several cats. The UTXO's REAL value is read
   * from electrs (never assumed 546, 546 is only the mint OUTPUT size,
   * not a property of an existing cat's UTXO). Used by deep-links that
   * already know the cat's outpoint; also unblocks e2e flows where ord
   * is unreachable and the picker would otherwise be empty (electrs
   * stays reachable, so the value lookup still resolves).
   */
  readonly catTxidParam = input<string | string[] | undefined>(undefined, { alias: 'catTxid' });
  readonly catVoutParam = input<string | string[] | undefined>(undefined, { alias: 'catVout' });

  /**
   * Network the frontend is configured against (injected via
   * `bitcoinNetwork` token in app.config.ts). Used for recipient-
   * address validation so the check honours regtest / testnet
   * builds instead of hard-failing anything but mainnet.
   */
  private readonly bitcoinNetwork = inject(bitcoinNetwork);

  // ---------- Live state ----------

  /** Connected wallet from WalletService (pushed into the orchestrator via setWallet). */
  readonly connectedWallet = toSignal(this.walletService.connectedWallet$, { initialValue: null });
  readonly state = computed(() => this.snap().state);
  /** Whether an open request has reached the sending phase; the button and the notice name it. */
  protected readonly walletAsk = inject(WalletAsk);

  /** The wallet is asked to sign: nothing on the page may look like a cancel (`stayWhileWalletIsAsked`). */
  readonly askingWallet = computed(() => this.state() === 'transferring');

  /** The SDK's sentence while the wallet that was asked is gone and has not answered. */
  readonly requestLeftOpen = computed(() => this.snap().requestLeftOpen);

  /**
   * The SDK's sentence about the last try, for the views that do not show the
   * error line above the button. The SDK clears what does not hold without a wallet.
   */
  readonly errorWithoutWallet = computed(() =>
    !this.connectedWallet() && this.snap().state === 'error' ? this.snap().userMessage : null,
  );

  abandonSignature(): void {
    this.orch.abandonSignature();
  }
  /** The failure in one plain sentence (SDK `describeTxFailure`); the page shows this, never the raw text. */
  readonly userMessage = computed(() => this.snap().userMessage);

  /** The assets behind every count in the SDK's `userMessage`, listed beside it. */
  readonly userMessageCounts = computed(() => this.snap().userMessageCounts);

  /** The cat coin's confirmation (`CatCoinConsent`): request, out-of-date sentence, the box. */
  readonly consent = new CatCoinConsent(this.snap, this.orch);
  readonly assetConsentRequest = this.consent.request;

  /** The SDK's information lines on the rare sats of the cat's coin that stay the wallet's own; empty when nothing stays. */
  readonly landingInfoDetails = computed(() => this.snap().landingInfoDetails);

  /** The error line above the button; empty while the confirmation already shows that sentence (`consent.tells`). */
  readonly errorLine = computed(() => (this.consent.tells(this.userMessage()) ? null : this.userMessage()));
  readonly successTxId = computed(() => this.snap().successTxId);
  readonly feeRate = computed(() => this.snap().feeRate);

  /** Sticky "the coin you picked is gone, confirm again" message on an FSCE
   *  refusal; held here (not the snapshot) because the handler re-reads. */
  readonly fundingReconfirm = signal<CoinSentenceParts | null>(null);
  /** Transient "the preview is catching up, try again" hint: the pin is still
   *  valid (execute ran before the simulation resolved the picked coin). */
  readonly fundingPreviewRetry = signal<string | null>(null);
  readonly catUtxo = computed(() => this.snap().catUtxo);
  readonly recipientAddress = computed(() => this.snap().recipientAddress);

  /**
   * The coin the transfer spends: the person's pick while it still covers, the
   * SDK's recommendation otherwise. Read from the snapshot, never matched up
   * locally, so the coin shown is the coin `transfer()` spends.
   */
  readonly resolvedFundingUtxo = computed(() => this.snap().resolvedFundingUtxo);

  /**
   * The verdict that goes with `resolvedFundingUtxo`: `scanning` while a
   * recompute is in flight, `null` after a failed one. The CTA proceeds only on
   * `ready` and `asset-notice`.
   */
  readonly resolvedFundingStatus = computed(() => this.snap().resolvedFundingStatus);

  /** Set when the coin the person picked is not the coin the transfer spends, with the reason. */
  readonly droppedSelection = computed(() => this.snap().droppedSelection);

  /**
   * The SDK's safe-auto funding recommendation. `expert-required` means no
   * content-clean coin covers the fee and the SDK will not spend the covering
   * one on its own, so the picker must surface for a deliberate override. Its
   * `candidates` are lifted to a `TxnOutput`-superset (status + bucket), so they
   * feed the UtxoPicker directly.
   */
  readonly fundingRecommendation = computed(() => this.snap().fundingRecommendation);

  /** Funding-UTXO list for the picker = the recommendation's candidates. */
  readonly fundingUtxos = computed<readonly TxnOutput[]>(() => this.fundingRecommendation().candidates);

  /** The transfer simulation (funding coin + fee + change), or null. */
  readonly simulation = computed(() => this.snap().simulation);

  /** No coin can fund the fee at this rate (nothing covers). */
  readonly insufficient = computed(() => this.fundingRecommendation().status === 'insufficient');

  /** What the SDK tells when no coin pays: its sentence with the amount and the address, else null. */
  readonly insufficientFunds = computed(() => this.snap().insufficientFunds);

  readonly fundingExpertRequired = computed(
    () => this.fundingRecommendation().status === 'expert-required',
  );

  /**
   * Why the SDK blocks (`expertRequiredCause`), null unless `expert-required`.
   * The warning copy branches on it: `named-assets` names what the covering
   * coin carries (a one-address wallet), `unnamed-assets` says the scan found
   * assets it could not name, `unknown-content` says the covering coins could
   * not be checked.
   */
  readonly expertCause = computed(() => refusedCoin(this.fundingRecommendation()).cause);

  /** The coin the SDK refuses to spend, which the notice describes while none is chosen (`refusedCoin`). */
  readonly expertCoin = computed(() => refusedCoin(this.fundingRecommendation()).coin);

  /**
   * `asset-notice`: no clean coin covers the fee, but a coin whose assets the
   * scan NAMED does AND the wallet keeps a SEPARATE payment address, so the SDK
   * auto-selects that coin and we INFORM rather than block (the asset-to-miner
   * ruling). CTA stays enabled; the obligation is to NAME what sits on the coin
   * before the click. On this branch the recommended coin can ITSELF over-pay
   * (dirty-branch best-fit is against the requirement, not the preferred
   * target): that ★+over-pay pair is intended, rendered by the picker, not a bug.
   */
  readonly assetNotice = computed(() => this.fundingRecommendation().status === 'asset-notice');

  /**
   * The coin the notice above the button names: the coin the transfer SPENDS
   * (`resolvedFundingUtxo`), whenever it is not clean (`spentCoinNotice`). It
   * covers the SDK's asset-notice choice, a deliberate pick while a clean coin
   * covers, and a deliberate pick on expert-required. While it is set, the
   * expert-required warning about the recommended coin stays away: that coin
   * is not the one spent.
   */
  readonly spentNotice = computed<FundingNoticePick | null>(() => spentCoinNotice(this.resolvedFundingUtxo()));

  /**
   * Per-coin fee for the picker's fee column, keyed by `outpointKey`, from the
   * snapshot's `candidateFees` (SDK owns the three fee states via
   * `absorbedSubDustSats`). Present on every status where a picker renders.
   */
  readonly feeByOutpoint = computed<ReadonlyMap<string, CandidateFeeRow>>(
    () => new Map(this.snap().candidateFees.map((f) => [outpointKey(f), f])),
  );

  /** Scan floor: coins below the funding requirement can't fund the transfer,
   *  so the picker skips scanning them. */
  readonly fundingRequirementSats = computed(() => this.snap().fundingRequirementSats);



  /**
   * The coin list opens by itself on `expert-required` and on a replaced pick;
   * otherwise when the person asks ("Change" in the cost line, or the notice's
   * action). On asset-notice it stays closed: the notice names the coin.
   */
  protected readonly coinList = new CoinListRequest();
  readonly coinListOpen = computed(() => this.fundingExpertRequired() || !!this.droppedSelection() || this.coinList.requested());
  readonly openCoinList = this.coinList.open;
  /** The muted line over the list on expert-required while no coin is chosen, the SDK's words for how to go on, with the assets behind a count (expertRequiredListDetails). */
  readonly expertListLine = computed(() => (this.resolvedFundingUtxo() ? null : expertRequiredListDetails(this.fundingRecommendation())));

  /** The cost line: the fee is what leaves the payment address; the cat moves on its own sats. */
  readonly transferCost = computed<{ totalSats: number; vsize: number; rows: CostRow[] } | null>(() => {
    const sim = this.simulation();
    if (!sim) return null;
    const funding = this.resolvedFundingUtxo();
    return {
      totalSats: sim.feeSats,
      vsize: sim.vsize,
      rows: [
        ...transactionRows(sim, this.feeByOutpoint(), funding),
      ],
    };
  });

  /**
   * The cost line before a wallet is connected: the SDK's pre-connect estimate
   * of the network fee at the held fee rate (`estimateTransferBeforeConnect`,
   * the shared pre-connect wallet), so the price shows before the connect
   * button. Null once a wallet is connected, where `transferCost` carries the
   * person's own coin.
   */
  readonly preConnectCost = computed<{ totalSats: number; vsize: number; rows: CostRow[] } | null>(() => {
    const rate = this.feeRate();
    if (this.connectedWallet() || rate === null || !(rate > 0)) return null;
    const est = estimateTransferBeforeConnect({ feeRatePerVbyte: rate, network: this.network });
    return {
      totalSats: est.totalSats,
      vsize: est.vsize,
      rows: [{ label: LEDGER_LABELS.networkFee, sats: est.networkFeeSats, vsize: est.vsize }],
    };
  });

  /** Sats in the family's money shape, the same grouping as the cost line. */
  readonly formatSatAmount = formatSatAmount;

  // ---------- My cats, async load ----------

  /* jscpd:ignore-start -- the holdings-resource plus selectedCatId/selectedHolding
     picker glue is deliberately mirrored on the money-path pages that let a wallet choose
     one of its own cats (transfer, place-bid, accept-bid). Each reads its own wallet
     signal and lives in its own zoneless component, so it stays per-page, not a base. */
  /**
   * Resource that fetches the user's current cat holdings (cat number +
   * current UTXO outpoint per cat) the moment a wallet connects. Drives
   * the cat-picker dropdown without requiring the user to know any txids.
   */
  readonly holdingsResource = rxResourceFixed({
    params: () => ({ ordinalsAddress: this.connectedWallet()?.ordinalsAddress ?? null }),
    stream: ({ params }) =>
      params.ordinalsAddress
        ? this.lookup.getMyHoldings(params.ordinalsAddress)
        : EMPTY,
  });

  readonly myHoldings = computed<readonly Cat21Holding[]>(
    () => this.holdingsResource.value() ?? [],
  );

  /** Currently selected cat (by inscription ID, stable across re-fetches). */
  readonly selectedCatId = signal<string | null>(null);

  readonly selectedHolding = computed<Cat21Holding | null>(() => {
    const id = this.selectedCatId();
    if (!id) return null;
    return this.myHoldings().find((h) => h.catId === id) ?? null;
  });
  /* jscpd:ignore-end */

  /** Recipient address as typed by the user (sync with orchestrator). */
  readonly recipientInput = signal<string>('');

  /**
   * Recipient address validation status. `null` while empty;
   * `'valid'` once it decodes against the configured Bitcoin network;
   * `'invalid'` on any decode failure (bad checksum, wrong HRP for
   * mainnet, garbled paste). The orchestrator's setRecipientAddress is
   * only called when the address is valid, prevents the wallet popup
   * from ever being asked to sign against a typo'd recipient.
   * Audit finding H4.
   */
  readonly recipientStatus = computed<'empty' | 'valid' | 'invalid'>(() => {
    const raw = this.recipientInput().trim();
    if (!raw) return 'empty';
    try {
      btc.Address(toScureNetwork(this.bitcoinNetwork)).decode(raw);
      return 'valid';
    } catch {
      return 'invalid';
    }
  });

  /** Sanity-check the broadcast txid before binding it into an [href]. Audit L2. */
  readonly safeSuccessTxId = computed<string | null>(() => {
    const txid = this.successTxId();
    if (!txid || !TXID_RE.test(txid)) return null;
    return txid.toLowerCase();
  });

  /** False while the fee field shows the SDK's message (FeesPicker.feeRateValidChange); the action waits for a usable rate. */
  readonly feeRateValid = signal(true);

  readonly canTransfer = computed(() => {
    if (this.unsure.open()) return false;
    if (!this.feeRateValid()) return false;
    if (!awaitsClick(this.snap())) return false;
    // The preview belongs to the current inputs; the SDK refuses otherwise.
    if (!this.snap().previewUpToDate) return false;
    if (!this.catUtxo() || this.catNotOnCoin() || this.checkingCoin()) return false;
    if (!this.recipientAddress()) return false;
    if (this.recipientStatus() !== 'valid') return false;
    if (!this.feeRate()) return false;
    // Assets that leave with the cat coin go only once the person confirmed them.
    if (!this.snap().assetConsentGiven) return false;
    const status = this.resolvedFundingStatus();
    return !!this.resolvedFundingUtxo() && (status === 'ready' || status === 'asset-notice');
  });

  /**
   * Wallet-swap form reset (audit M5). When the connected wallet's
   * ordinals address changes (different wallet picked AND it's not
   * just a BehaviorSubject re-emission), clear the local form fields
   * the orchestrator doesn't own: typed recipient, picked cat. The
   * orchestrator itself already resets its own state on wallet change;
   * this effect closes the form-state-leak gap.
   */
  private lastSeenOrdinalsAddress: string | null = null;

  constructor() {
    // Bind the orchestrator snapshot to a signal; unsubscribe on destroy.
    this.destroyRef.onDestroy(this.orch.subscribe((s) => this.snap.set(s)));

    // Push the connected wallet into the orchestrator (it fetches funding UTXOs
    // + recomputes). Async + dedupes internally.
    effect(() => {
      const w = this.connectedWallet();
      void this.orch.setWallet(
        w
          ? {
              type: w.type,
              ordinalsAddress: w.ordinalsAddress,
              ordinalsPublicKey: w.ordinalsPublicKey,
              paymentAddress: w.paymentAddress,
              paymentPublicKey: w.paymentPublicKey,
            }
          : null,
      );
    });

    // The cat the page shows is the cat the orchestrator gets (`chosenCat`).
    effect(() => {
      const holding = this.chosenCat();
      if (holding) {
        this.orch.setCatUtxo({
          catNumber: holding.catNumber,
          catId: holding.catId,
          txid: holding.txid,
          vout: holding.vout,
          value: holding.value,
        });
      } else {
        this.orch.setCatUtxo(null);
      }
    });

    // Wallet-swap form reset (audit M5).
    effect(() => {
      const w = this.connectedWallet();
      const currentAddress = w?.ordinalsAddress ?? null;
      // First emission (null → wallet, or wallet → wallet stable) is
      // recorded but doesn't reset; only actual switches do.
      if (this.lastSeenOrdinalsAddress === null) {
        this.lastSeenOrdinalsAddress = currentAddress;
        return;
      }
      if (this.lastSeenOrdinalsAddress === currentAddress) return;
      this.lastSeenOrdinalsAddress = currentAddress;
      // Wallet swapped. Clear form fields the orchestrator doesn't own.
      this.selectedCatId.set(null);
      this.recipientInput.set('');
      this.prefilledFor = null; // re-arm prefill for the new wallet
    });

    // Prefill the cat from the "?catNumber=" query param. Waits for the cat
    // behind the number and for the holdings. If the connected wallet doesn't
    // hold that cat, the param is silently ignored, form works normally.
    effect(() => {
      const catNumber = this.link().catNumber;
      const catId = this.linkCatId();
      const holdings = this.myHoldings();
      if (catId === null || this.urlCatOutpoint() || holdings.length === 0) return;
      if (this.prefilledFor === catNumber) return;
      const match = holdings.find((h) => h.catId === catId && h.catNumber === catNumber);
      if (!match) return; // wallet doesn't hold this cat
      this.prefilledFor = catNumber;
      this.selectedCatId.set(match.catId);
    });
  }

  /** See catNumberParam JSDoc: guards the prefill effect from re-running. */
  private prefilledFor: number | null = null;

  /**
   * What the link carries, by the SDK's `parseTransferQueryParams`, the
   * canonical parser for the URL shape `buildTransferQueryParams` mints; a
   * value it refuses, or one the link carries more than once, is null.
   */
  private readonly link = computed(() => parseTransferQueryParams({
    catNumber: this.catNumberParam(),
    catTxid: this.catTxidParam(),
    catVout: this.catVoutParam(),
  }));

  /**
   * The link carries a number or a coin that does not read as one. Such a link
   * is not followed at all: what is left of it could mean another cat.
   */
  readonly linkUnreadable = computed(() => {
    const { catNumber, catOutpoint } = this.link();
    return (this.catNumberParam() !== undefined && catNumber === null)
      || ((this.catTxidParam() !== undefined || this.catVoutParam() !== undefined) && !catOutpoint);
  });

  /** The number the link names, and 0 is one: the Genesis Cat. Null when the link names none or is not followed. */
  readonly linkCatNumber = computed(() => (this.linkUnreadable() ? null : this.link().catNumber));

  /** The link names a coin but not which cat of it: the person chooses one of theirs. */
  readonly linkWithoutNumber = computed(() => !this.linkUnreadable() && this.link().catNumber === null && !!this.link().catOutpoint);

  /** The coin the link names, beside a number. Untrusted: only {@link urlCatHolding} acts on it. */
  readonly urlCatOutpoint = computed<CatOutpoint | null>(() => (this.linkCatNumber() === null ? null : this.link().catOutpoint));

  /**
   * Which cat has the number in the link, by our own indexer; `catId` is null
   * when no cat has it. The SDK moves the coin only if this cat is on it.
   */
  readonly linkCatResource = rxResourceFixed({
    params: () => ({ catNumber: this.linkCatNumber() }),
    stream: ({ params: { catNumber } }) =>
      catNumber === null ? of(null) : this.lookup.getCatIdByNumber(catNumber).pipe(map((catId) => ({ catNumber, catId }))),
  });

  /** The answer for the number the link names now. The resource keeps its last value while it loads the next. */
  private readonly linkCat = computed(() => {
    const cat = this.linkCatResource.value();
    return cat && cat.catNumber === this.linkCatNumber() ? cat : null;
  });

  private readonly linkCatId = computed(() => this.linkCat()?.catId ?? null);

  /** No cat has the number in the link. */
  readonly linkCatUnknown = computed(() => this.linkCat()?.catId === null);

  /** The indexer did not say which cat has the number in the link. */
  readonly linkCatFailed = computed(() => this.linkCatNumber() !== null && !!this.linkCatResource.error());

  /**
   * The URL-asserted outpoint, resolved against electrs and gated on
   * ownership: `catTxid`/`catVout` are untrusted, so the transfer only ever
   * operates on a cat the connected wallet verifiably holds (its owning
   * scriptPubKey address equals `connectedWallet.ordinalsAddress`), never an
   * arbitrary outpoint the link asserted. electrs is used rather than ord's
   * per-address inscription index because the latter lags the chain: a cat
   * minted moments ago is not in the ord holdings yet, so a holdings gate
   * would wrongly reject a cat the wallet verifiably holds. Fail closed while
   * the lookup is in flight and whenever the owner address doesn't match.
   */
  readonly urlCatOwnedResource = rxResourceFixed({
    params: () => ({
      outpoint: this.urlCatOutpoint(),
      ownerAddress: this.connectedWallet()?.ordinalsAddress ?? null,
    }),
    stream: ({ params }) =>
      params.outpoint && params.ownerAddress
        ? this.lookup.getOwnedHoldingByOutpoint(
            params.outpoint.txid,
            params.outpoint.vout,
            params.ownerAddress,
          ).pipe(switchMap((coin) => (coin ? this.withContent(coin) : of(null))))
        : EMPTY,
  });

  /**
   * electrs shows an output of a transaction for ever, so the owner check
   * alone also passes for a cat that has left: the SDK's coin read says
   * whether it is spent, in a block or in the mempool, and which cats sit on
   * it. After a read that fails the page says the coin is unchecked
   * (`content: null`); the SDK reads it again before it asks the wallet. A
   * coin it then knows to be spent always ends the transfer. One that still
   * cannot be read ends it too, unless the person confirmed that its content
   * is unchecked: then the wallet is asked.
   */
  private withContent(coin: LinkedCoin['coin']): Observable<LinkedCoin> {
    return defer(() => this.scanner.inspectCatUtxo(`${coin.txid}:${coin.vout}`)).pipe(
      map((content) => ({ coin, content })),
      catchError(() => of({ coin, content: null })),
    );
  }

  /** The linked coin once it is read. The resource keeps its last value while it loads the next, which is another coin. */
  private readonly linkedCoin = computed<LinkedCoin | null>(() =>
    this.urlCatOwnedResource.isLoading() ? null : this.urlCatOwnedResource.value() ?? null,
  );

  /** The linked coin was this wallet's and is spent: the cat is not there any more. */
  readonly urlCatSpent = computed(() => this.linkedCoin()?.content?.spent ?? false);

  /** Whether the linked coin is spent could not be read. */
  readonly urlCatUnchecked = computed(() => this.linkedCoin()?.content === null);

  /** Whether the cat number in the link is on the linked coin; null when the link names none or nothing says. */
  private readonly linkNumberOnCoin = computed<boolean | null>(() => {
    const { catNumber } = this.link();
    const linked = this.linkedCoin();
    return linked && catNumber !== null ? coinCarriesCat(linked.content, linked.coin, catNumber) : null;
  });

  /** The number in the link when the linked coin does not carry that cat, else null. */
  readonly urlCatOtherNumber = computed(() => (this.linkNumberOnCoin() === false ? this.link().catNumber : null));

  /** The confirmation the SDK asks for already says that this coin could not be checked, so the page does not say it twice. */
  readonly urlCatUncheckedToldBySdk = computed(() => {
    const request = this.assetConsentRequest();
    const coin = this.urlCatOutpoint();
    return !!request?.unchecked && !!coin && request.outpoint === `${coin.txid}:${coin.vout}`;
  });

  readonly spentSentence = OUTPOINT_SPENT_SENTENCES.transfer;

  /** The linked cat and coin are still being looked up. */
  readonly urlCatLoading = computed(() => this.urlCatOwnedResource.isLoading() || this.linkCatResource.isLoading());

  /** The cat the link names, to send with the linked coin: this wallet's, not spent, and not known to lack that cat. */
  readonly urlCatHolding = computed<Cat21Holding | null>(() => {
    const linked = this.linkedCoin();
    const catNumber = this.linkCatNumber();
    const catId = this.linkCatId();
    if (!linked || linked.content?.spent || this.urlCatOtherNumber() !== null || catNumber === null || catId === null) return null;
    return { ...linked.coin, catNumber, catId };
  });

  /** The link leads to nothing that can be sent. */
  readonly linkRefused = computed(() =>
    this.linkUnreadable() || (!!this.urlCatOutpoint() && !this.urlCatLoading() && !this.urlCatHolding()),
  );

  /**
   * The one cat the page shows and the transfer sends. A link that names a
   * coin decides alone; without one it is the cat picked from the list. Both
   * are this wallet's: the list comes from its holdings, the linked coin only
   * resolves once electrs confirms it sits on the wallet's ordinals address.
   */
  readonly chosenCat = computed<Cat21Holding | null>(() => {
    if (this.linkUnreadable()) return null;
    return this.urlCatOutpoint() ? this.urlCatHolding() : this.selectedHolding();
  });

  /** What the page lists as moving: the SDK's read for the preview, before that the read of the linked coin. */
  readonly movingContent = computed(() => this.catUtxoContent() ?? (this.urlCatHolding() ? this.linkedCoin()?.content ?? null : null));

  /** The coin is read once more between the click and the wallet. */
  readonly checkingCoin = signal(false);

  /**
   * The button says "Checking…": the cats, the coin or the price are being
   * read. The SDK's status is `scanning` as well while the form still lacks a
   * cat or a recipient; then nothing is read, and the button names its action.
   */
  readonly checking = computed(() =>
    this.checkingCoin()
    || (!this.linkRefused() && (this.holdingsResource.isLoading() || this.urlCatLoading()))
    || (this.resolvedFundingStatus() === 'scanning' && !!this.catUtxo() && this.recipientStatus() === 'valid'),
  );

  /** What that last read found changed, and on which coin. */
  private readonly changedAtClick = signal<{ outpoint: string; catNumber: number | null } | null>(null);

  /**
   * The coin to send does not carry the cats the page shows, by the preview's
   * read or by the one at the click; else null. `catNumber` is the cat that is
   * missing, null when only a cat the page did not show is there.
   */
  readonly catNotOnCoin = computed<{ catNumber: number | null } | null>(() => {
    const coin = this.catUtxo();
    const changed = this.changedAtClick();
    if (coin && changed?.outpoint === outpointKey(coin)) return changed;
    const cat = this.chosenCat();
    return cat && coinCarriesCat(this.catUtxoContent(), cat, cat.catNumber) === false ? { catNumber: cat.catNumber } : null;
  });

  /**
   * Reads the coin once more and compares it with what the page shows: the
   * same outpoint, the same cats. True when the wallet may be asked. A read
   * that fails is the SDK's to judge: it reads the coin again itself and asks
   * for a confirmation of a coin it cannot check.
   */
  private async coinIsAsShown(): Promise<boolean> {
    const { catUtxo: coin, catUtxoContent: shown, simulation, previewUpToDate } = this.snap();
    // The SDK refuses such a call by itself, with its sentence.
    if (!coin || !previewUpToDate) return true;
    const outpoint = outpointKey(coin);
    const chosen = this.chosenCat();
    if (chosen && outpointKey(chosen) !== outpoint) {
      this.changedAtClick.set({ outpoint, catNumber: chosen.catNumber });
      return false;
    }
    if (!shown?.indexed) return true;
    this.checkingCoin.set(true);
    try {
      const now = await this.scanner.inspectCatUtxo(outpoint);
      const changed = now.indexed && !now.spent ? changedCat(shown, now, coin) : null;
      if (changed) {
        this.changedAtClick.set({ outpoint, catNumber: changed.catNumber });
        return false;
      }
    } catch {
      // Left to the SDK, see above.
    } finally {
      this.checkingCoin.set(false);
    }
    // The click was for the preview it was made on; another one needs its own.
    return this.snap().simulation === simulation;
  }

  // ---------- Commands ----------

  onCatPick(catId: string): void {
    this.selectedCatId.set(catId || null);
  }

  onRecipientChange(value: string): void {
    this.recipientInput.set(value);
    // Only push into the orchestrator if the address actually decodes.
    // Audit H4: the wallet popup is no longer the last line of defense.
    const trimmed = value.trim();
    if (!trimmed) {
      this.orch.setRecipientAddress(null);
      return;
    }
    try {
      btc.Address(toScureNetwork(this.bitcoinNetwork)).decode(trimmed);
      this.orch.setRecipientAddress(trimmed);
    } catch {
      this.orch.setRecipientAddress(null);
    }
  }

  async onTransferClick(): Promise<void> {
    if (this.checkingCoin() || !(await this.coinIsAsShown())) return;
    // No orchestrator setter between the click and the call below: any setter
    // (even the same fee rate again) marks the preview stale and the SDK
    // refuses the call as preview-stale. The button is gated on the preview
    // instead (can*, previewUpToDate and 'scanning').
    this.fundingReconfirm.set(null);
    this.fundingPreviewRetry.set(null);
    // Pass the export/paste bridge unconditionally: injected wallets ignore it,
    // a watch-only (xpub) wallet signs through it. The bridge is
    // Observable-based; the orchestrator wants a Promise, so bridge it. The
    // orchestrator signs+broadcasts internally and updates its snapshot, so
    // there is nothing to bind here.
    try {
      await this.orch.transfer((unsigned) => firstValueFrom(this.psbtBridge.promptForSignedPsbt(unsigned)));
    } catch (err) {
      this.unsure.take(err);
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
    }
  }

  /**
   * An empty form. The SDK's reset reads the wallet's coins again after a
   * transfer that went out, and the button waits for them. After an unclear
   * answer it does not: a transfer paid by another coin could confirm beside
   * the first one.
   */
  onResetClick(): void {
    this.unsure.clear();
    this.changedAtClick.set(null);
    this.orch.reset();
    this.selectedCatId.set(null);
    this.recipientInput.set('');
    this.holdingsResource.reload();
    this.urlCatOwnedResource.reload();
  }

  /** FeesPicker's feeRateChange forwarded into the transfer orchestrator. */
  onFeeRateChange(rate: number): void {
    this.orch.setFeeRate(rate);
  }

  /** UtxoPicker's selectionChange forwarded into the transfer orchestrator. */
  onFundingUtxoSelectionChange(utxo: TxnOutput): void {
    this.fundingReconfirm.set(null);
    this.fundingPreviewRetry.set(null);
    this.orch.setSelectedFundingUtxo(utxo);
  }
}
