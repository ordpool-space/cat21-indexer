import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, Injector, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import { RouterLink } from '@angular/router';
import {
  awaitsClick,
  LEDGER_LABELS,
  expertRequiredListDetails,
  CoinSentenceParts,
  formatInSats,
  formatSatAmount,
  AUTO_SCAN_MAX_VALUE_SAT,
  CandidateFeeRow,
  Cat21MintOrchestrator,
  Cat21Service,
  MintSnapshot,
  SMALL_UTXO_WARNING_THRESHOLD_SAT,
  SimulateTransactionResult,
  TxnOutput,
  FundingNoticePick,
  fundingNoticeView,
  UtxoAssetDetail,
  UtxoContent,
  UtxoContentScanner,
  UtxoScanBucket,
  UtxoScanState,
  UtxoSimulationRow,
  WalletService,
  bucketOf,
  outpointKey,
  runeNamesFromContent,
  usesSingleAddress,
} from 'ordpool-sdk';

import { bitcoinNetwork, cat21Config } from '../../shared/sdk-tokens';
import { catAssetLinks } from '../../shared/cat-asset-links';
import { rescanFundingCoin } from '../../shared/rescan-funding-coin';

import { cat21OrchestratorPorts } from '../../shared/cat21-orchestrator-ports';
import { spentCoinNotice } from '../../shared/spent-coin-notice';
import { handleFundingExecuteError } from '../../shared/funding-execute-errors';
import { AssetConsent, AssetConsentTickList } from '../../shared/asset-consent/asset-consent';
import { LandingInfo } from '../../shared/landing-info/landing-info';
import { DroppedSelectionNotice } from '../../shared/dropped-selection-notice/dropped-selection-notice';
import { FundingAssetList } from '../../shared/funding-asset-list/funding-asset-list';
import { FeesPicker } from '../../shared/fees-picker/fees-picker';
import { UtxoPicker } from '../../shared/utxo-picker/utxo-picker';
import { PsbtExportBridgeService } from '../../shared/psbt-export-bridge/psbt-export-bridge.service';
import { inscriptionReviewLink, runeEtchingReviewLink } from '../../shared/funding-asset-links';
import { RuneEtchingService } from '../../shared/rune-etching.service';
import { SingleAddressNote } from '../../shared/single-address-note/single-address-note';
import { WalletConnect } from '../../shared/wallet-connect/wallet-connect';
import { ShortenString } from '../../shared/shorten-string';
import { CostLine, CostRow, ledgerRemainder } from '../../shared/cost-line/cost-line';
import { FundingNotice } from '../../shared/funding-notice/funding-notice';
import { InsufficientFundsMessage } from '../../shared/insufficient-funds/insufficient-funds';
import { refusedCoin } from '../../shared/refused-coin';
import { CoinListRequest } from '../../shared/coin-list-request';
import { sameCoinsToScan } from '../../shared/coins-to-scan';
import { SentenceCounts } from '../../shared/sentence-counts/sentence-counts';
import { WalletAsk } from '../../shared/wallet-waiting-notice/wallet-ask';
import { RequestLeftOpen } from '../../shared/wallet-waiting-notice/request-left-open';
import { CoinSentence } from '../../shared/coin-sentence';
import { KeptTransaction, UnsureSend, UnsureSendNotice } from '../../shared/unsure-send/unsure-send';
import { WaitingMintsService } from '../../shared/waiting-mints.service';
import { walletHistory } from '../../shared/wallet-history';
import { WalletWaitingNotice } from '../../shared/wallet-waiting-notice/wallet-waiting-notice';
import { openSends } from '../../shared/open-sends/open-sends.service';

interface ViableUtxoRow {
  utxo: TxnOutput;
  simulation: SimulateTransactionResult;
  scan: UtxoScanState;
  bucket: UtxoScanBucket;
}

@Component({
  selector: 'app-mint',
  templateUrl: './mint.html',
  imports: [CoinSentence, UnsureSendNotice, SentenceCounts, WalletWaitingNotice, RequestLeftOpen, RouterLink, FeesPicker, WalletConnect, SingleAddressNote, UtxoPicker, DroppedSelectionNotice, ShortenString, CostLine, FundingNotice, InsufficientFundsMessage, AssetConsent, LandingInfo],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Mint {
  private psbtBridge = inject(PsbtExportBridgeService);
  private scanner = inject(UtxoContentScanner);
  private runeEtching = inject(RuneEtchingService);
  private walletService = inject(WalletService);
  private config = inject(cat21Config);
  private destroyRef = inject(DestroyRef);

  /**
   * The framework-agnostic mint orchestrator, CONSTRUCTED (not injected, the
   * SDK's Angular @Injectable orchestrators are gone). It owns the
   * select -> fee -> build -> sign -> broadcast pipeline with signing wired
   * internally; we only wire the four shared ports + read its snapshot.
   *
   * The `inject(..., { optional: true }) ??` prefix is the unit-test seam: in
   * production nothing provides the SDK class, so it resolves to `null` and the
   * real orchestrator is `new`-constructed here. A spec provides a drivable
   * stub via `{ provide: Cat21MintOrchestrator, useValue }`, which short-
   * circuits the `new` (and its `inject`ed deps) entirely.
   */
  private orch = inject(Cat21MintOrchestrator, { optional: true })
    ?? new Cat21MintOrchestrator(
      // `'derive'` opts mint into the asset-to-miner safeguard: when only a
      // coin with NAMED assets covers, a separate-address wallet NOTICEs and
      // proceeds and a one-address wallet WARNs and blocks; a coin whose assets
      // are unnamed or whose content is unknown blocks on every wallet. The
      // orchestrator resolves the topology from the wallet context it holds
      // (setWallet), so this page never computes it.
      // Pass the injected scanner (the DI singleton the picker + summary read) so
      // the recommendation's any-size force-scan lands in the states$ they render.
      inject(WalletAsk).markSending({
        ...cat21OrchestratorPorts(inject(Cat21Service), this.config, inject(bitcoinNetwork), 'derive', this.scanner),
        history: inject(walletHistory),
        openSends: inject(openSends),
      }),
    );

  /** The mint that may have gone out without a clear answer; while it is open no second one can be signed. */
  readonly unsure = new UnsureSend();

  /** Reactive mirror of the orchestrator's snapshot; bound once in the constructor. */
  private snap = signal<MintSnapshot>(this.orch.getSnapshot());

  private readonly injector = inject(Injector);
  /** The signed mint in this browser's history. */
  protected readonly kept: KeptTransaction = {
    check: (txid) => this.injector.get(WaitingMintsService).check(txid),
    sendAgain: (txid) => this.injector.get(WaitingMintsService).sendAgain(txid),
  };

  /** Where successfully minted tx ids link out (ordpool owns the tx-detail page). */
  readonly txLinkBase = 'https://ordpool.space/tx/';

  /** Sats in the family's money shape, the same grouping as the cost line. */
  readonly formatInSats = formatInSats;
  readonly formatSatAmount = formatSatAmount;

  /** In-family review link for an inscription found on a funding UTXO (shared). */
  readonly inscriptionReviewLink = inscriptionReviewLink;

  /** [name, balance-value] pairs on a scanned UTXO, for the rune rows. */
  runeEntries(content: UtxoContent): [string, unknown][] {
    return Object.entries(content.runes ?? {});
  }

  /**
   * In-family etching-tx link for a rune, once its name has resolved, else null
   * (render plain text). Resolution is kicked off per scan by the effect below,
   * never per render.
   */
  runeEtchingHref(name: string): string | null {
    const txid = this.runeEtching.etchings().get(name);
    return txid ? runeEtchingReviewLink(txid, name) : null;
  }

  /** Names the cats on a coin as `Cat #N` links (shared with the notice and warnings). */
  readonly catAssetLinks = catAssetLinks;

  /** Auto-scan threshold passed through to the template for the "Scan anyway" label. */
  readonly autoScanThreshold = AUTO_SCAN_MAX_VALUE_SAT;

  // ---------- Live state ----------

  /**
   * Connected wallet from WalletService. The orchestrator no longer owns the
   * wallet; we push it in via `setWallet` (see the constructor effect).
   */
  /* jscpd:ignore-start -- deliberate parallel signal glue across the four money-path
     pages (mint, transfer, place-bid, accept-bid): each binds the connected wallet
     via toSignal and mirrors the orchestrator snapshot into per-page computeds. The
     "setWallet re-emission" rule keeps this per-page and guarded (no shared base), so
     it is marked here, not extracted. */
  readonly connectedWallet = toSignal(this.walletService.connectedWallet$, { initialValue: null });
  readonly state = computed(() => this.snap().state);
  /** Whether an open request has reached the sending phase; the button and the notice name it. */
  protected readonly walletAsk = inject(WalletAsk);

  /** The wallet is asked to sign: nothing on the page may look like a cancel (`stayWhileWalletIsAsked`). */
  readonly askingWallet = computed(() => this.state() === 'minting');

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
  readonly errorMessage = computed(() => this.snap().errorMessage);
  readonly successTxId = computed(() => this.snap().successTxId);
  readonly feeRate = computed(() => this.snap().feeRate);
  /* jscpd:ignore-end */
  /** The person's explicit pick (`selectUtxoOutput`), null while the SDK chooses. */
  readonly selectedUtxo = computed(() => this.snap().selectedUtxo);

  /**
   * What already sits on the sat the new cat goes onto and leaves the wallet
   * with it: one checkbox per request, labelled with the SDK's statements,
   * never ticked before the person ticks it (HQ money-path rule, "a WARNING
   * with an unticked checkbox").
   */
  readonly assetConsentRequests = computed(() => this.snap().assetConsentRequests);
  readonly consentTicks = new AssetConsentTickList(this.orch, (s: MintSnapshot) => s.assetConsentRequests);
  /**
   * The SDK's sentence for a funding coin it refuses for what leaves the
   * wallet with the mint, to the miner as fee or with the sat the new cat
   * goes onto (`actionInputRefusal`), shown neutral above the
   * boxes. With requests the boxes lift it ("… Confirm it below to use this
   * coin."); without, another coin from the picker does ("… so it is not
   * used."). The coin list stays either way.
   */
  readonly consentReason = computed(() => this.snap().actionInputRefusal?.userMessage ?? null);

  /** The assets behind every count in that sentence, listed beside it. */
  readonly consentReasonCounts = computed(() => this.snap().actionInputRefusal?.userMessageCounts ?? []);

  /** The assets behind every count in the SDK's `userMessage`, listed beside it. */
  readonly userMessageCounts = computed(() => this.snap().userMessageCounts);
  /**
   * Where the new cat lands when what is there stays the wallet's own, in the
   * SDK's words: information, never a warning, never a gate.
   */
  readonly landingInfoDetails = computed(() => this.snap().landingInfoDetails);

  /**
   * The coin the mint spends: the person's pick while it still covers, the
   * SDK's recommendation on `auto` and `asset-notice` otherwise, null when the
   * SDK spends nothing. Read from the snapshot, never matched up locally, so the
   * coin shown is the coin `mint()` spends.
   */
  readonly resolvedFundingUtxo = computed(() => this.snap().resolvedFundingUtxo);

  /**
   * The coin that is chosen: the one the mint spends, or the person's pick
   * while its confirmation is still open (the SDK resolves no coin until every
   * box is ticked). While it is set, nothing on the page asks for a choice.
   */
  readonly chosenCoin = computed(() =>
    this.resolvedFundingUtxo()
      ?? (this.assetConsentRequests().length > 0 && !this.droppedSelection() ? this.selectedUtxo() : null));

  /**
   * The verdict that goes with `resolvedFundingUtxo`: `scanning` while a
   * recompute is in flight, `null` after a failed one. The CTA proceeds only on
   * `ready` and `asset-notice`.
   */
  readonly resolvedFundingStatus = computed(() => this.snap().resolvedFundingStatus);

  /** What the SDK tells when no coin pays: its sentence with the amount and the address, else null. */
  readonly insufficientFunds = computed(() => this.snap().insufficientFunds);

  /** Set when the coin the person picked is not the coin the mint spends, with the reason. */
  readonly droppedSelection = computed(() => this.snap().droppedSelection);

  private readonly simulations = computed<UtxoSimulationRow[]>(() => this.snap().simulations);
  private readonly scanStates = toSignal(this.scanner.states$, { initialValue: new Map<string, UtxoScanState>() as ReadonlyMap<string, UtxoScanState> });

  /**
   * The SDK's safe-auto funding recommendation: a content-clean covering coin
   * (`status: 'auto'`), or a non-auto status when only asset-bearing /
   * unknown-content / still-scanning / insufficient coins cover. It is the
   * single source of the mint's auto-pick, never a raw value-based pre-pick
   * (which would adopt an unscanned or scan-failed coin). One implementation in
   * the SDK so ordpool + cat21.space + the wallet can't drift.
   */
  protected readonly fundingRecommendation = computed(() => this.snap().fundingRecommendation);

  /**
   * The recommendation the picker marks a coin from. When the SDK refuses the
   * recommended coin outright for what sits on its first sat
   * (`recommendedUsable` false), no coin is marked "Recommended" or
   * "Best fit": the picker gets the recommendation without its coin.
   */
  protected readonly pickerRecommendation = computed(() => {
    const rec = this.fundingRecommendation();
    return this.snap().recommendedUsable ? rec : { ...rec, recommended: null };
  });

  /** True when no content-clean coin covers the mint and the SDK blocks, so
   *  the picker must surface for a deliberate override. */
  readonly fundingExpertRequired = computed(() => this.fundingRecommendation()?.status === 'expert-required');

  /**
   * Why the SDK blocks, read off its recommendation (`expertRequiredCause`),
   * null unless the status is `expert-required`. The warning copy branches on
   * it: `named-assets` names what the covering coin carries (a one-address
   * wallet), `many-assets` counts what it carries too much of to name, `unnamed-assets` says the scan found assets it could not name,
   * `unknown-content` says the covering coins could not be checked.
   */
  readonly expertCause = computed(() => refusedCoin(this.fundingRecommendation()).cause);

  /** The coin the SDK refuses to spend, which the notice describes while none is chosen (`refusedCoin`). */
  readonly expertCoin = computed(() => refusedCoin(this.fundingRecommendation()).coin);

  /**
   * `asset-notice`: no clean coin covers, but a coin whose assets the scan
   * NAMED does AND the wallet keeps a SEPARATE payment address, so the SDK
   * auto-selects that coin and we INFORM rather than block (the maintainer's
   * asset-to-miner ruling). The CTA stays enabled: the proceed-vs-block decision
   * is the SDK's (`resolveFundingPick` returns the coin here, null on
   * `expert-required`), not this template's. The notice obligation is ours:
   * name what sits on the coin, visibly, before the click.
   */
  readonly assetNotice = computed(() => this.fundingRecommendation()?.status === 'asset-notice');

  /**
   * Diagnostic-only (rendered into a display:none marker like transfer's), so an
   * e2e can attribute a stuck funding state precisely instead of guessing from a
   * screenshot: the recommendation status, whether a coin was auto-selected, and
   * the two address-topology inputs `resolveFundingTopology('derive', …)` reads.
   */
  readonly debugFunding = computed(() => {
    const rec = this.fundingRecommendation();
    const w = this.connectedWallet();
    const r = rec?.recommended;
    return {
      status: rec?.status ?? 'none',
      hasSelected: !!this.resolvedFundingUtxo(),
      hasRecommended: !!r,
      recommendedOutpoint: r ? `${r.txid}:${r.vout}` : '',
      candidates: rec?.candidates?.length ?? 0,
      payEqOrd: !!w && w.paymentAddress === w.ordinalsAddress,
    };
  });

  /**
   * The coin the mint SPENDS (`resolvedFundingUtxo`) whenever it is not clean
   * (`spentCoinNotice`): the SDK's asset-notice choice, a deliberate pick while
   * a clean coin covers, and a deliberate pick on expert-required. While it is
   * set, the expert-required warning about the recommended coin stays away:
   * that coin is not the one spent.
   */
  readonly spentNotice = computed<FundingNoticePick | null>(() => spentCoinNotice(this.resolvedFundingUtxo()));

  /**
   * The spent coin the notice above the button names, in the SDK's words
   * (`fundingNoticeView`): one whose scan found assets, named or not, or whose
   * scan failed. A coin not scanned yet, or still scanning, gets the page's
   * own line with its "Check it" action instead. No notice when the SDK has
   * nothing to name beyond what the info line already tells (`landingInfo`:
   * the landing sat's assets stay the wallet's own).
   */
  readonly spentNoticeCoin = computed<FundingNoticePick | null>(() => {
    const coin = this.spentNotice();
    if (coin?.bucket !== 'assets' && coin?.bucket !== 'failed') return null;
    return fundingNoticeView(coin, { status: this.resolvedFundingStatus() ?? 'ready' }) === null ? null : coin;
  });

  /** What the asset-notice names: the spent coin's assets, while the SDK itself chose an asset coin (`asset-notice`). */
  readonly noticeAssets = computed<UtxoAssetDetail | null>(() =>
    this.assetNotice() ? (this.spentNoticeCoin()?.assets ?? null) : null,
  );

  /** Every coin that covers the mint, with its simulation, largest first. Changes with the coins and the fee rate, never with a scan. */
  private readonly viableSimulations = computed(() =>
    this.simulations()
      .filter((r): r is { utxo: TxnOutput; simulation: SimulateTransactionResult; insufficient: false } =>
        !r.insufficient && r.simulation !== null,
      )
      .sort((a, b) => b.utxo.value - a.utxo.value),
  );

  /**
   * Every viable (sufficient) UTXO annotated with scan state + bucket, sorted
   * desc by value. Uncapped: the SDK's best-fit recommendation is the SMALLEST
   * covering coin, which can fall outside the top-10-by-value display list, so
   * the summary row of the coin the mint spends is looked up in this full set,
   * not the capped display list.
   */
  readonly allViableRows = computed<ViableUtxoRow[]>(() => {
    const scanMap = this.scanStates();
    return this.viableSimulations()
      .map((r): ViableUtxoRow => {
        const outpoint = `${r.utxo.txid}:${r.utxo.vout}`;
        const scan = scanMap.get(outpoint) ?? { kind: 'not-scanned' };
        return { utxo: r.utxo, simulation: r.simulation, scan, bucket: bucketOf(scan) };
      });
  });

  /** The "choose a different source" display list: the viable rows capped at 10
   *  (highest-value first) to keep the expert picker readable. */
  readonly viableRows = computed<ViableUtxoRow[]>(() => this.allViableRows().slice(0, 10));

  /**
   * The candidate coins the shared `UtxoPicker` enumerates: the SDK's full
   * annotated candidate list (same source transfer + place-bid feed it), so
   * unfundable coins show in place marked "can't fund" rather than vanishing.
   */
  readonly pickerUtxos = computed<readonly TxnOutput[]>(
    () => this.fundingRecommendation()?.candidates ?? [],
  );

  /** The largest coins that can pay for the mint, for the scanner; a new value only when the coins are others. */
  private readonly coinsToScan = computed(
    () => this.viableSimulations().slice(0, 10).map((r) => ({ txid: r.utxo.txid, vout: r.utxo.vout, value: r.utxo.value })),
    { equal: sameCoinsToScan },
  );

  /**
   * Per-coin fee for the picker's fee column, keyed by `outpointKey`, straight
   * from the orchestrator snapshot's `candidateFees` (the SDK owns the three
   * fee states via `absorbedSubDustSats`; a new SDK test pins this number to the
   * orchestrator's own per-UTXO grid, so it agrees with the summary panel).
   */
  readonly feeByOutpoint = computed<ReadonlyMap<string, CandidateFeeRow>>(
    () => new Map(this.snap().candidateFees.map((f) => [outpointKey(f), f])),
  );

  /** Scan floor: coins below the funding requirement can't fund the mint, so
   *  the picker skips scanning them. */
  readonly fundingRequirementSats = computed(() => this.snap().fundingRequirementSats);



  /**
   * The mint proceeds when a fee rate is set, the orchestrator is idle, and the
   * SDK's verdict on the coin it would spend is `ready` or `asset-notice`.
   */
  /** False while the fee field shows the SDK's message (FeesPicker.feeRateValidChange); the action waits for a usable rate. */
  readonly feeRateValid = signal(true);

  readonly canMint = computed(() => {
    if (this.unsure.open()) return false;
    if (!this.feeRateValid()) return false;
    if (this.feeRate() === null || !awaitsClick(this.snap())) return false;
    // The preview belongs to the current inputs; the SDK refuses otherwise.
    if (!this.snap().previewUpToDate) return false;
    // What leaves with the new cat's sat goes only once the person confirmed it.
    if (!this.snap().assetConsentGiven) return false;
    const status = this.resolvedFundingStatus();
    return !!this.resolvedFundingUtxo() && (status === 'ready' || status === 'asset-notice');
  });

  /** The viable rows keyed by `outpointKey`, for the summary lookup. */
  private readonly viableRowByOutpoint = computed<ReadonlyMap<string, ViableUtxoRow>>(
    () => new Map(this.allViableRows().map((r) => [outpointKey(r.utxo), r])),
  );

  /** The summary panel's row: the coin the mint spends, with its simulation and scan state. */
  readonly selectedRow = computed<ViableUtxoRow | null>(() => {
    const spend = this.resolvedFundingUtxo();
    return spend ? (this.viableRowByOutpoint().get(outpointKey(spend)) ?? null) : null;
  });

  /**
   * Whether the "Choose a different funding source" panel opens
   * pre-expanded. True when the person's pick was replaced
   * (`droppedSelection`, the notice asks them to pick another) and in the
   * shallow-water cases (the SDK spends no coin, or the coin it spends is one
   * whose safety we couldn't verify), false on the happy path (a clean or
   * probably-clean source). Users can still toggle either way.
   */
  readonly pickerOpenByDefault = computed<boolean>(() => {
    if (this.droppedSelection()) return true;
    const sel = this.selectedRow();
    if (!sel) return this.viableRows().length > 0;
    // asset-notice: the SDK itself spends the asset coin and the notice above
    // the button names it; the list stays closed until "Choose another coin"
    // or "Change" (HQ FORM-CONCEPT.md "The coin list"). A coin the person
    // picked keeps the list open, they are working in it.
    if (this.assetNotice() && !this.selectedUtxo()) return false;
    return sel.bucket === 'assets' || sel.bucket === 'failed';
  });

  /**
   * The coin list is open when the page opens it by default (above) or the
   * person asked for it: "Change" in the cost line, or the notice's action.
   */
  protected readonly coinList = new CoinListRequest();
  readonly coinListOpen = computed(() => this.pickerOpenByDefault() || this.coinList.requested());
  readonly openCoinList = this.coinList.open;
  /** The muted line over the list on expert-required while no coin is chosen, the SDK's words for how to go on, with the assets behind a count (expertRequiredListDetails). */
  readonly expertListLine = computed(() => (this.chosenCoin() ? null : expertRequiredListDetails(this.fundingRecommendation())));

  /**
   * The cost line (HQ FORM-CONCEPT.md "Cost line"): what leaves the payment
   * address (the fee plus the sats the new cat lives on) and its breakdown,
   * read off the simulation of the coin the mint spends.
   */
  readonly mintCost = computed<{ totalSats: number; vsize: number; rows: CostRow[] } | null>(() => {
    const sel = this.selectedRow();
    if (!sel) return null;
    const fee = Number(sel.simulation.finalTransactionFee);
    const cat = Number(sel.simulation.amountToRecipient);
    const change = Number(sel.simulation.changeAmount);
    const remainder = ledgerRemainder(change, this.feeByOutpoint().get(outpointKey(sel.utxo)));
    return {
      totalSats: fee + cat,
      // The size the SDK simulated for this coin; never estimated here.
      vsize: sel.simulation.vsize,
      rows: [
        { label: LEDGER_LABELS.networkFee, sats: fee, vsize: sel.simulation.vsize },
        ...remainder.leftover,
        { label: LEDGER_LABELS.newAsset('cat'), sats: cat },
        ...remainder.change,
      ],
    };
  });

  /**
   * The cost line before a wallet is connected: the SDK's pre-connect estimate
   * at the held fee rate (`preConnectEstimate`, the shared pre-connect wallet),
   * so the price shows before the connect button. Null once a wallet is set,
   * where `mintCost` carries the person's own coin.
   */
  readonly preConnectCost = computed<{ totalSats: number; vsize: number; rows: CostRow[] } | null>(() => {
    const est = this.snap().preConnectEstimate;
    if (!est) return null;
    return {
      totalSats: est.totalSats,
      vsize: est.vsize,
      rows: [
        { label: LEDGER_LABELS.networkFee, sats: est.networkFeeSats, vsize: est.vsize },
        { label: LEDGER_LABELS.newAsset('cat'), sats: est.catSats },
      ],
    };
  });

  /**
   * Whether the connected wallet exposes one address for both payments
   * and ordinals. Uses the SDK's `usesSingleAddress` (ground truth: it
   * compares the two addresses the wallet actually returned). Unisat / OKX
   * / Wizz / Binance / Alby: same. Xverse / Leather / Phantom / Cat21
   * Wallet: different. On a single-address wallet, every UTXO at the
   * payment address is also potentially an ordinals-bearing UTXO; the
   * picker has to warn the user before they accidentally spend an
   * inscription / rune / cat sat as transaction change.
   */
  readonly isSingleAddressWallet = computed<boolean>(() => usesSingleAddress(this.connectedWallet()));

  /**
   * Whether to show the "small UTXO on single-address wallet" warning
   * for the currently selected row. Stays fee-rate-agnostic; purely
   * a content-safety hint about small UTXOs that we couldn't (or
   * weren't asked to) scan. Once a row is `scanned-clean`, this
   * disappears; once a row is `scanned-with-assets`, the more
   * specific asset-found warning takes over.
   */
  readonly showSmallUtxoWarning = computed<boolean>(() => {
    const sel = this.selectedRow();
    if (!sel) return false;
    if (!this.isSingleAddressWallet()) return false;
    if (sel.bucket === 'clean' || sel.bucket === 'assets') return false;
    return sel.utxo.value <= SMALL_UTXO_WARNING_THRESHOLD_SAT;
  });

  /** Was a UTXO-load error from the orchestrator. */
  // Loading or preparing the coins failed before any mint: the SDK's plain
  // sentence (coins-unavailable, preview-failed), never the raw fetch text.
  readonly utxoError = computed(() => this.state() === 'error' && !this.mintAttempted() ? this.snap().userMessage : null);

  /** Was a mint-time error from the orchestrator. */
  // The failure in one plain sentence (SDK `describeTxFailure`), never the
  // raw text a node or wallet answered; that stays in `errorMessage`.
  // After a click every failure is the mint's, including a refusal that keeps
  // state 'ready' (preview-stale: the price changed while you clicked).
  readonly mintError = computed(() => (this.mintAttempted() ? this.snap().userMessage : null));

  private mintAttempted = signal(false);

  /**
   * A sticky "the coin you picked is gone, confirm again" message, set when the
   * SDK throws a `FundingSelectionChangedError` on mint: the pinned coin left the
   * wallet or stopped covering, so the SDK refuses the click rather than spend a
   * coin the person never confirmed. Held HERE, not in the snapshot error,
   * because the handler releases the pin and re-reads the coins, which clears the
   * snapshot; the sticky message keeps the refusal readable while the panel moves
   * to the coin that would be spent now. Nulled on a fresh pick or a new attempt.
   */
  readonly fundingReconfirm = signal<CoinSentenceParts | null>(null);
  private lastWalletAddress: string | null = null;

  // ---------- Lifecycle ----------

  constructor() {
    // Bind the orchestrator snapshot to a signal (fires immediately + on every
    // change). Unsubscribe on destroy.
    this.destroyRef.onDestroy(this.orch.subscribe((s) => this.snap.set(s)));

    // Kick off rune-etching lookups when a flagged source is selected, not per
    // render. Only the selected source shows a rune row here (the expert list
    // shows value + fee), so resolving its names covers the panel; the service
    // is idempotent and caches, so re-selecting the same coin costs nothing.
    effect(() => {
      const sel = this.selectedRow();
      if (sel?.scan.kind === 'scanned-with-assets') {
        this.runeEtching.resolve(this.runeNames(sel.scan.content));
      }
    });

    // Push wallet changes into the orchestrator; it (re)fetches the wallet's
    // UTXOs and recomputes. `setWallet` is async + dedupes internally, so a
    // BehaviorSubject re-emission of the same wallet is a no-op there.
    /* jscpd:ignore-start -- the setWallet push effect is deliberately mirrored on each
       money-path page; the "setWallet re-emission" rule keeps it per-page and guarded
       in the SDK, so it is marked, not extracted into a shared base. */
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
    /* jscpd:ignore-end */

    // Wipe the scanner cache when one wallet swaps out for another,
    // the previous wallet's UTXO outpoints aren't relevant to the new
    // one and would otherwise accumulate forever on a long-lived
    // session. Initial null → wallet is excluded: the scanner is
    // already empty so a reset would be a no-op anyway, and skipping
    // it avoids clobbering scan state any consumer pushed in early.
    effect(() => {
      const addr = this.connectedWallet()?.ordinalsAddress ?? null;
      if (this.lastWalletAddress !== null && addr !== this.lastWalletAddress) {
        this.scanner.reset();
      }
      this.lastWalletAddress = addr;
    });

    // Eager-scan small UTXOs the moment they arrive from electrs. The
    // scanner dedupes by outpoint + throttles fan-out internally. Bound to
    // the coins and the fee rate and not to the scan states: the scanner
    // leaves the coins it did not ask a silent index about at `not-scanned`,
    // and a trigger on every state change would ask again without end, in the
    // places a picked coin's own check waits for.
    effect(() => {
      this.feeRate();
      this.scanner.autoScan(this.coinsToScan());
    });
  }

  // ---------- Commands ----------

  selectUtxo(row: ViableUtxoRow): void {
    this.selectUtxoOutput(row.utxo);
  }

  /**
   * The shared `UtxoPicker`'s `selectionChange` handler: the person's explicit
   * pick. The SDK keeps spending it while it covers and reports a replaced pick
   * in `droppedSelection` (the picker disables the pick control on unfundable
   * rows, so this only ever receives a coin that can fund at the current rate).
   */
  selectUtxoOutput(utxo: TxnOutput): void {
    this.fundingReconfirm.set(null);
    this.orch.setSelectedUtxo(utxo);
  }

  /** Scan / retry one coin and re-read through the orchestrator (`rescanFundingCoin`). */
  readonly rescanCoin = (outpoint: string): void => {
    void rescanFundingCoin(this.scanner, this.orch, outpoint);
  };

  scanRow(row: ViableUtxoRow): void {
    this.rescanCoin(outpointKey(row.utxo));
  }

  /**
   * "Retry scan" on the `unknown-content` warning. The recommendation comes from
   * the orchestrator's own scan port, so the retry asks the orchestrator to
   * re-scan the covering coins and recompute (`rescanFunding()`; a failed scan
   * is never cached), scanning the recommended coin's row badge first when there
   * is one.
   */
  retryFundingScan(): void {
    const r = this.fundingRecommendation()?.recommended;
    if (r) {
      this.rescanCoin(outpointKey(r));
    } else {
      void this.orch.rescanFunding();
    }
  }

  async mint(): Promise<void> {
    // No orchestrator setter between the click and the call below: any setter
    // (even the same fee rate again) marks the preview stale and the SDK
    // refuses the call as preview-stale. The button is gated on the preview
    // instead (can*, previewUpToDate and 'scanning').
    this.mintAttempted.set(true);
    this.fundingReconfirm.set(null);
    try {
      // Pass the export/paste bridge unconditionally: injected wallets ignore
      // it, a watch-only (xpub) wallet signs through it. The bridge is
      // Observable-based; the orchestrator wants a Promise, so bridge it. The
      // orchestrator signs+broadcasts internally and updates its snapshot
      // (state/errorMessage/successTxId), so there is nothing to bind here.
      await this.orch.mint((unsigned) => firstValueFrom(this.psbtBridge.promptForSignedPsbt(unsigned)));
    } catch (err) {
      this.unsure.take(err);
      // The pinned coin is gone or stopped covering: the SDK refuses the click
      // (nothing signed). Release the stale pin and re-read so the panel moves to
      // the coin that would be spent now, keeping a sticky confirm-again message.
      // Mint cannot reach the preview-updating error, so no retry handler here.
      if (handleFundingExecuteError(err, {
        releasePin: () => this.orch.setSelectedUtxo(null),
        refresh: () => void this.orch.refreshUtxos(),
        onReconfirm: (m) => this.fundingReconfirm.set(m),
      })) {
        return;
      }
      // Otherwise a sign or broadcast failure lands in the snapshot (state
      // 'error', errorMessage), which mintError() surfaces. A FundingBlockedError
      // is thrown before the snapshot changes, and only while its
      // fundingRecommendation is `expert-required`: the expert-required warning
      // already renders that recommendation's cause and named assets, the same
      // facts the error carries, and the CTA is disabled.
    }
    // Signed, but this browser could not keep it, whether or not sending worked. It is no failure for the person.
    const { historyError } = this.orch.getSnapshot();
    if (historyError !== null) console.error(`The mint could not be kept in this browser: ${historyError}`);
  }

  /**
   * An empty form. The SDK's reset reads the wallet's coins again after a mint
   * that went out, and the button waits for them. After an unclear answer it
   * does not: a mint with another coin could confirm beside the first one, and
   * the person would pay twice.
   */
  mintAnother(): void {
    this.unsure.clear();
    this.mintAttempted.set(false);
    this.orch.reset();
  }

  // ---------- Template helpers ----------

  /** Helper for template, bigint → number for the | number pipe. */
  toNumber(n: bigint): number { return Number(n); }

  /** Pass-through to the SDK helper so the template can read rune names off a UtxoContent. */
  runeNames(content: UtxoContent): string[] { return runeNamesFromContent(content); }

  /** FeesPicker's feeRateChange forwarded into this page's orchestrator. */
  onFeeRateChange(rate: number): void {
    this.orch.setFeeRate(rate);
  }
}
