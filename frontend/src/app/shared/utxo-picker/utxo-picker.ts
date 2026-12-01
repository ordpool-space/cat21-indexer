import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  bucketOf,
  CandidateFeeRow,
  CandidateFeeState,
  classifyCandidateFee,
  COIN_LIST_ARIA_LABEL,
  CoinAssetPart,
  coinAssetParts,
  CoinCardView,
  coinCardView,
  FundingRecommendationStatus,
  outpointKey,
  runeNamesFromContent,
  toAssetDetail,
  TxnOutput,
  UtxoContentScanner,
  UtxoScanBucket,
  UtxoScanState,
} from 'ordpool-sdk';

import { AssetPart } from '../asset-part/asset-part';
import { cat21CoinLink } from '../coin-links';
import { RuneEtchingService } from '../rune-etching.service';

/** One coin of the list: the wallet's UTXO, its scan, and the card the SDK writes for it. */
export interface UtxoPickerCard {
  utxo: TxnOutput;
  bucket: UtxoScanBucket;
  /** Every visible string of the card, from the SDK's `coinCardView`, rendered verbatim. */
  view: CoinCardView;
  /** The SDK's reading of the coin's fee row (`classifyCandidateFee`), for the card's `data-fee-state`; null without a fee row. */
  feeState: CandidateFeeState | null;
  /**
   * The coin's named assets in parts (coinAssetParts), the same lines and links
   * as `view.contentLines` with the identifier apart; empty when the scan named
   * none ("Plain bitcoin", or what could not be named or checked), and then the
   * card shows `view.contentLines`.
   */
  assetParts: CoinAssetPart[];
}

/**
 * The funding coin list of mint, transfer and make-offer (HQ FORM-CONCEPT.md
 * "The coin list"). Every string a card shows comes from the SDK's
 * `coinCardView`, so the sites and the wallet render one card; this component
 * owns only the layout, the radio and the re-scan action.
 *
 * The consumer owns the candidate coins (`utxos`), the recommendation that
 * decides the badge, the coin the action will spend (`selected`), and what a
 * pick does (`selectionChange`, into the orchestrator's explicit pick). The
 * picker starts the content scan of every coin (the scanner is a shared
 * singleton and dedupes) and joins each coin with its scan.
 */
@Component({
  selector: 'app-utxo-picker',
  templateUrl: './utxo-picker.html',
  styleUrl: './utxo-picker.scss',
  imports: [AssetPart],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UtxoPicker {
  private scanner = inject(UtxoContentScanner);
  private runeEtching = inject(RuneEtchingService);

  /** Candidate funding UTXOs to enumerate and scan. */
  readonly utxos = input.required<readonly TxnOutput[]>();

  /**
   * The coin the action will spend, the checked radio: the orchestrator
   * snapshot's `resolvedFundingUtxo`, the person's pick while it still covers
   * and the SDK's recommendation otherwise. Null = nothing will be spent yet.
   */
  readonly selected = input<{ txid: string; vout: number } | null>(null);

  /**
   * The flow's funding recommendation (the snapshot's). The SDK reads the
   * badge from it: "Recommended" on the coin it would spend (`auto`,
   * `asset-notice`), marked in place and never sorted to the top; "Best fit,
   * not picked" on the coin it refuses to spend (`expert-required`).
   */
  readonly recommendation = input<{ status: FundingRecommendationStatus; recommended: { txid: string; vout: number } | null } | null>(null);

  /**
   * Per-coin fee, keyed by `outpointKey`, from the orchestrator's
   * `candidateFees`. The fee differs between coins (sub-dust change folds into
   * the miner fee), so it is part of the pick.
   */
  readonly feeByOutpoint = input<ReadonlyMap<string, CandidateFeeRow> | null>(null);

  /**
   * The action's funding requirement in sats. Coins below it cannot fund the
   * action, so the scanner skips them (`autoScan`'s `minValueSat` floor).
   * Null = scan every coin.
   */
  readonly minScanValueSat = input<number | null>(null);

  /**
   * What a card's re-scan does with the outpoint. Required, and the page
   * passes `rescanFundingCoin` bound to its own orchestrator: a scan that only
   * updates the card leaves the orchestrator's recommendation on the old
   * answer, so a pinned coin whose re-scan finds an asset would still be spent.
   */
  readonly rescan = input.required<(outpoint: string) => void>();

  /** The fee rate the coins are priced at, named in "too small at 5 sat/vB". */
  readonly feeRate = input<number | null>(null);

  /** Fires when the person picks a coin. The page stores it on the orchestrator. */
  readonly selectionChange = output<TxnOutput>();

  readonly ariaLabel = COIN_LIST_ARIA_LABEL;

  private readonly scanStates = toSignal(this.scanner.states$, {
    initialValue: new Map<string, UtxoScanState>() as ReadonlyMap<string, UtxoScanState>,
  });

  /** One card per coin, largest first; the recommendation is marked in place, never moved. */
  readonly cards = computed<UtxoPickerCard[]>(() => {
    const scans = this.scanStates();
    const fees = this.feeByOutpoint();
    const selected = this.selected();
    const etchings = this.runeEtching.etchings();
    const runeEtchingTxid = (name: string) => etchings.get(name) ?? null;
    const options = {
      feeRate: this.feeRate(),
      recommendation: this.recommendation(),
      pickedOutpoint: selected ? outpointKey(selected) : null,
      runeEtchingTxid,
      linkFor: cat21CoinLink(runeEtchingTxid),
    };
    return [...this.utxos()]
      .sort((a, b) => b.value - a.value)
      .map((utxo) => {
        const key = outpointKey(utxo);
        const scan = scans.get(key) ?? { kind: 'not-scanned' };
        const bucket = bucketOf(scan);
        const content = scan.kind === 'scanned-with-assets' ? scan.content : null;
        const fee = fees?.get(key) ?? null;
        const view = coinCardView(
          {
            txid: utxo.txid,
            vout: utxo.vout,
            value: utxo.value,
            bucket,
            assets: content ? toAssetDetail(content) : undefined,
            status: utxo.status,
          },
          { ...options, fee },
        );
        const assetParts = bucket === 'assets' && content ? coinAssetParts(toAssetDetail(content), options) : [];
        return { utxo, bucket, view, feeState: fee ? classifyCandidateFee(fee) : null, assetParts };
      });
  });

  constructor() {
    // Start the scan of every incoming coin. The scanner dedupes.
    effect(() => {
      const floor = this.minScanValueSat();
      this.scanner.autoScan(
        this.utxos().map((u) => ({ txid: u.txid, vout: u.vout, value: u.value })),
        floor ?? undefined,
      );
    });

    // Resolve the etching of every rune on a scanned coin, so its line links
    // to it. The service is idempotent and caches.
    effect(() => {
      const scans = this.scanStates();
      const names = this.utxos().flatMap((u) => {
        const scan = scans.get(outpointKey(u));
        return scan?.kind === 'scanned-with-assets' ? runeNamesFromContent(scan.content) : [];
      });
      if (names.length > 0) this.runeEtching.resolve(names);
    });

    // No pick here: the orchestrator picks a clean covering coin through the
    // SDK's recommendation, so the list only displays and passes on a click.
  }

  /** Shortened identifiers stay whole inside the SDK's line text. */

  onPick(card: UtxoPickerCard): void {
    this.selectionChange.emit(card.utxo);
  }

  onRescan(card: UtxoPickerCard): void {
    this.rescan()(card.view.outpoint);
  }
}
