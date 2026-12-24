import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { EMPTY, Observable, catchError, defer, firstValueFrom, map, of, switchMap } from 'rxjs';
import * as btc from '@scure/btc-signer';
import {
  LEDGER_LABELS,
  OUTPOINT_SPENT_SENTENCES,
  expertRequiredListDetails,
  CoinSentenceParts,
  formatSatAmount,
  CandidateFeeRow,
  Cat21Holding,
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

import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';

import { cat21OrchestratorPorts } from '../../shared/cat21-orchestrator-ports';
import { spentCoinNotice } from '../../shared/spent-coin-notice';
import { handlePinnedFundingExecuteError } from '../../shared/funding-execute-errors';
import { FeesPicker } from '../../shared/fees-picker/fees-picker';
import { DroppedSelectionNotice } from '../../shared/dropped-selection-notice/dropped-selection-notice';
import { PsbtExportBridgeService } from '../../shared/psbt-export-bridge/psbt-export-bridge.service';
import { UtxoPicker } from '../../shared/utxo-picker/utxo-picker';
import { rescanFundingCoin } from '../../shared/rescan-funding-coin';
import { WalletConnect } from '../../shared/wallet-connect/wallet-connect';
import { CatUtxoLookupService, MyCatHolding } from '../../shared/cat-utxo-lookup.service';
import { rxResourceFixed } from '../../shared/rx-resource-fixed';
import { CatSatAssets } from '../../shared/cat-sat-assets/cat-sat-assets';
import { ShortenString } from '../../shared/shorten-string';
import { CostLine, CostRow, transactionRows } from '../../shared/cost-line/cost-line';
import { AssetConsent, CatCoinConsent } from '../../shared/asset-consent/asset-consent';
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

const TXID_RE = /^[0-9a-f]{64}$/i;

@Component({
  selector: 'app-transfer',
  templateUrl: './transfer.html',
  imports: [CoinSentence, UnsureSendNotice, OutpointLink, SentenceCounts, WalletWaitingNotice, RequestLeftOpen, CatSatAssets, FeesPicker, UtxoPicker, WalletConnect, DroppedSelectionNotice, ShortenString, CostLine, FundingNotice, InsufficientFundsMessage, OrdAddressNotice, AssetConsent],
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
      inject(WalletAsk).markSending(cat21OrchestratorPorts(this.cat21, this.config, this.network, 'derive', this.scanner)),
    );
  /** Scan / retry one funding coin and re-read through the orchestrator (`rescanFundingCoin`). */
  readonly rescanCoin = (outpoint: string): void => {
    void rescanFundingCoin(this.scanner, this.orch, outpoint);
  };

  /** The transfer that may have gone out without a clear answer; while it is open no second one can be signed. */
  readonly unsure = new UnsureSend();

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
   * `/cat/:catNumber`. Pre-selects the cat in the picker once the
   * connected wallet's holdings resolve. If the wallet doesn't hold
   * this cat, we ignore the param, form works as today.
   */
  readonly catNumberParam = input<string | undefined>(undefined, { alias: 'catNumber' });

  /**
   * Query params `?catTxid=<txid>&catVout=<n>`, direct override for
   * the picker. When both are present, skip the ord-driven holdings
   * lookup and use them as the cat UTXO. The UTXO's REAL value is read
   * from electrs (never assumed 546, 546 is only the mint OUTPUT size,
   * not a property of an existing cat's UTXO). Used by deep-links that
   * already know the cat's outpoint; also unblocks e2e flows where ord
   * is unreachable and the picker would otherwise be empty (electrs
   * stays reachable, so the value lookup still resolves).
   */
  readonly catTxidParam = input<string | undefined>(undefined, { alias: 'catTxid' });
  readonly catVoutParam = input<string | undefined>(undefined, { alias: 'catVout' });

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
  readonly consent = new CatCoinConsent(this.snap, (consents) => this.orch.setAssetConsents(consents));
  readonly assetConsentRequest = this.consent.request;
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

  readonly myHoldings = computed<readonly MyCatHolding[]>(
    () => this.holdingsResource.value() ?? [],
  );

  /** Currently selected cat (by inscription ID, stable across re-fetches). */
  readonly selectedCatId = signal<string | null>(null);

  readonly selectedHolding = computed<MyCatHolding | null>(() => {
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
    if (this.state() !== 'ready') return false;
    // The preview belongs to the current inputs; the SDK refuses otherwise.
    if (!this.snap().previewUpToDate) return false;
    if (!this.catUtxo()) return false;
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

    // Push the cat the user means to transfer to the orchestrator. Both
    // sources are ownership-backed: the dropdown pick comes from the wallet's
    // own holdings and takes precedence; the deep-link falls back to
    // `urlCatHolding`, which only resolves once electrs confirms the outpoint
    // sits on the connected wallet's ordinals address (fail closed while that
    // lookup is in flight). So an unowned `?catTxid/catVout` never becomes the
    // transfer target.
    effect(() => {
      const holding = this.selectedHolding() ?? this.urlCatHolding();
      if (holding) {
        this.orch.setCatUtxo({
          catNumber: holding.catNumber,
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

    // Prefill catNumber from the "?catNumber=" query param. Waits for
    // holdings to resolve. If the connected wallet doesn't hold that
    // cat, the param is silently ignored, form works normally.
    effect(() => {
      const catNumberRaw = this.catNumberParam();
      const holdings = this.myHoldings();
      if (!catNumberRaw || holdings.length === 0) return;
      if (this.prefilledFor === catNumberRaw) return;
      const n = Number.parseInt(catNumberRaw, 10);
      if (!Number.isFinite(n) || n < 0) return;
      const match = holdings.find((h) => h.catNumber === n);
      if (!match) return; // wallet doesn't hold this cat
      this.prefilledFor = catNumberRaw;
      this.selectedCatId.set(match.catId);
    });
  }

  /** See catNumberParam JSDoc: guards the prefill effect from re-running. */
  private prefilledFor: string | null = null;

  /**
   * Cat outpoint parsed from `?catTxid=&catVout=` query params. Returns
   * null when either param is missing or malformed. Carries only the
   * outpoint + display cat number; it is untrusted and only acted on once
   * {@link urlCatHolding} confirms the wallet holds that outpoint.
   */
  readonly urlCatOutpoint = computed<{ txid: string; vout: number; catNumber: number | null } | null>(() => {
    // Router's `withComponentInputBinding()` delivers the params via
    // input signals (catNumberParam, catTxidParam, catVoutParam). Feed
    // them to the SDK's `parseTransferQueryParams`, the canonical
    // parser for the same URL shape `buildTransferQueryParams` mints.
    const parsed = parseTransferQueryParams({
      catNumber: this.catNumberParam() ?? null,
      catTxid: this.catTxidParam() ?? null,
      catVout: this.catVoutParam() ?? null,
    });
    if (!parsed.catOutpoint) return null;
    // catNumber is display-only (not part of the tx signing surface). A link
    // without a readable one stays null, and the page then names no number.
    return {
      catNumber: parsed.catNumber,
      txid: parsed.catOutpoint.txid,
      vout: parsed.catOutpoint.vout,
    };
  });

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
            // A holding needs a number; the page shows it only when the link carried one.
            params.outpoint.catNumber ?? 0,
            params.ownerAddress,
          ).pipe(switchMap((holding) => (holding ? this.withSpent(holding) : of(null))))
        : EMPTY,
  });

  /**
   * electrs shows an output of a transaction for ever, so the owner check
   * alone also passes for a cat that has left: the SDK's coin read says
   * whether it is spent, in a block or in the mempool. After a read that
   * fails the page says the coin is unchecked (`spent: null`); the SDK reads
   * it again before it asks the wallet. A coin it then knows to be spent always
   * ends the transfer. One that still cannot be read ends it too, unless the
   * person confirmed that its content is unchecked: then the wallet is asked.
   */
  private withSpent(holding: Cat21Holding): Observable<{ holding: Cat21Holding; spent: boolean | null }> {
    return defer(() => this.scanner.inspectCatUtxo(`${holding.txid}:${holding.vout}`)).pipe(
      map((content) => ({ holding, spent: content.spent })),
      catchError(() => of({ holding, spent: null })),
    );
  }

  /** The linked coin was this wallet's and is spent: the cat is not there any more. */
  readonly urlCatSpent = computed(() => this.urlCatOwnedResource.value()?.spent ?? false);

  /** Whether the linked coin is spent could not be read. */
  readonly urlCatUnchecked = computed(() => this.urlCatOwnedResource.value()?.spent === null);

  /** The confirmation the SDK asks for already says that this coin could not be checked, so the page does not say it twice. */
  readonly urlCatUncheckedToldBySdk = computed(() => {
    const request = this.assetConsentRequest();
    const coin = this.urlCatOutpoint();
    return !!request?.unchecked && !!coin && request.outpoint === `${coin.txid}:${coin.vout}`;
  });

  readonly spentSentence = OUTPOINT_SPENT_SENTENCES.transfer;

  readonly urlCatHolding = computed<Cat21Holding | null>(() => {
    const owned = this.urlCatOwnedResource.value();
    return owned && !owned.spent ? owned.holding : null;
  });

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

  onResetClick(): void {
    this.unsure.clear();
    this.orch.reset();
    this.selectedCatId.set(null);
    this.recipientInput.set('');
    this.holdingsResource.reload();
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
