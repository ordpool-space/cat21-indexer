import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output } from '@angular/core';
import { CoinAssetPart, FundingNoticeView, UtxoAssetDetail, coinAssetParts, fundingNoticeView } from 'ordpool-sdk';

import { cat21CoinLink } from '../coin-links';
import { FundingAssetList, AssetLineKind } from '../funding-asset-list/funding-asset-list';
import { RuneEtchingService } from '../rune-etching.service';

/**
 * The one funding notice of a spending form (HQ FORM-CONCEPT.md "The notice
 * box"): the SDK's `fundingNoticeView` for the coin the action spends, its
 * heading, one line per asset (a rune with its amount on this coin), one
 * sentence on where they go, and one action that opens the coin list. Amber,
 * and the page places it directly above its button. The page decides WHEN it
 * shows (the SDK's funding status); this component renders the SDK's words.
 */
@Component({
  selector: 'app-funding-notice',
  templateUrl: './funding-notice.html',
  imports: [FundingAssetList],
  host: { class: 'c21-notice', role: 'status' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FundingNotice {
  private runeEtching = inject(RuneEtchingService);

  /** What the coin the action spends carries; the scan named it. */
  readonly assets = input.required<UtxoAssetDetail>();

  /** Test-id prefix for the asset lines and the sentence (`<prefix>-inscription`, `<prefix>-text`). */
  readonly testidPrefix = input.required<string>();

  /** The one action: "Choose another coin" (asset-notice) or "Choose a coin" (expert-required). */
  readonly actionLabel = input.required<string>();

  readonly chooseCoin = output<void>();

  /** The SDK's words for this coin. The page shows the notice only for a coin whose assets the scan named. */
  readonly view = computed<FundingNoticeView | null>(() =>
    fundingNoticeView({ bucket: 'assets', assets: this.assets() }, this.linkOptions()));

  /** The notice's asset lines in parts, the same lines and links as `view().assetLines`, with the identifier apart. */
  readonly assetParts = computed<CoinAssetPart[]>(() => coinAssetParts(this.assets(), this.linkOptions()));

  /** Each rune line links to its etching once resolved, every other asset where cat21CoinLink sends it. */
  private readonly linkOptions = computed(() => {
    const etchings = this.runeEtching.etchings();
    const runeEtchingTxid = (name: string) => etchings.get(name) ?? null;
    return { runeEtchingTxid, linkFor: cat21CoinLink(runeEtchingTxid) };
  });

  /** The kind of each asset line, in the SDK's order (inscriptions, runes, cats, the rare sat), for its test id. */
  readonly kinds = computed<AssetLineKind[]>(() => {
    const a = this.assets();
    const cats = a.cats.length > 0 ? a.cats.length : a.catIds.length;
    return [
      ...a.inscriptionIds.map((): AssetLineKind => 'inscription'),
      ...a.runeNames.map((): AssetLineKind => 'rune'),
      ...Array.from({ length: cats }, (): AssetLineKind => 'cat'),
      ...(a.rareSat ? ['raresat' as const] : []),
    ];
  });

  constructor() {
    // Resolve the rune etchings when the notice appears, so a rune line links
    // to its etching. The service is idempotent and caches settled answers.
    effect(() => {
      const names = this.assets().runeNames;
      if (names.length > 0) this.runeEtching.resolve(names);
    });
  }
}
