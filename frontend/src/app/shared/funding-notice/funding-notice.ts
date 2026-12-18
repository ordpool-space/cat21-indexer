import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output } from '@angular/core';
import { FundingNoticePick, FundingNoticeView, fundingNoticeView } from 'ordpool-sdk';

import { cat21CoinLink } from '../coin-links';
import { FundingAssetList, AssetLineKind } from '../funding-asset-list/funding-asset-list';
import { RuneEtchingService } from '../rune-etching.service';

/**
 * The one funding notice of a spending form (HQ FORM-CONCEPT.md "The notice
 * box"): the SDK's `fundingNoticeView` for the coin the action spends, its
 * heading, one line per asset (a rune with its amount on this coin), one
 * sentence on where they go, and one action that opens the coin list. Amber,
 * and the page places it directly above its button. Content the page projects
 * (a "Try again" for a coin whose scan failed) sits beside the action. The page decides WHICH
 * coin it names (the coin the action spends, or on expert-required the coin
 * the SDK refuses); this component renders the SDK's words for that coin's
 * bucket: named assets, assets it could not name, or content it could not
 * check.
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

  /** The coin's scan bucket and, where the scan reported them, its assets. */
  readonly coin = input.required<FundingNoticePick>();

  /** Test-id prefix for the asset lines and the sentence (`<prefix>-inscription`, `<prefix>-text`). */
  readonly testidPrefix = input.required<string>();

  /** The one action: "Choose another coin" (asset-notice) or "Choose a coin" (expert-required). */
  readonly actionLabel = input.required<string>();

  readonly chooseCoin = output<void>();

  /** The SDK's words for this coin; null for a clean coin, which needs no notice. */
  readonly view = computed<FundingNoticeView | null>(() => fundingNoticeView(this.coin(), this.linkOptions()));

  /** Each rune line links to its etching once resolved, every other asset where cat21CoinLink sends it. */
  private readonly linkOptions = computed(() => {
    const etchings = this.runeEtching.etchings();
    const runeEtchingTxid = (name: string) => etchings.get(name) ?? null;
    return { runeEtchingTxid, linkFor: cat21CoinLink(runeEtchingTxid) };
  });

  /**
   * The kind of each asset line, for its test id, read off the SDK's own line
   * (`parts.kind`), so one id per line however many rare sats a coin carries.
   * The line without parts is the SDK's "Other content on this coin could not
   * be checked".
   */
  readonly kinds = computed<AssetLineKind[]>(() =>
    (this.view()?.assetLines ?? []).map((line): AssetLineKind => {
      if (!line.parts) return 'incomplete';
      return line.parts.kind === 'rare-sat' ? 'raresat' : line.parts.kind;
    }));

  constructor() {
    // Resolve the rune etchings when the notice appears, so a rune line links
    // to its etching. The service is idempotent and caches settled answers.
    effect(() => {
      const names = this.coin().assets?.runeNames ?? [];
      if (names.length > 0) this.runeEtching.resolve(names);
    });
  }
}
