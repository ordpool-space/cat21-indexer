import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { UtxoAssetDetail } from 'ordpool-sdk';

import { FundingAssetList } from '../funding-asset-list/funding-asset-list';

/**
 * The one funding notice of a spending form (HQ FORM-CONCEPT.md "The funding
 * states"): a title line, the assets of the coin the action spends, one
 * sentence on where they go, one action that opens the coin list. Amber, and
 * the page places it directly above its button. The page decides WHEN it shows
 * (the SDK's funding status); this component only gives it its one shape.
 */
@Component({
  selector: 'app-funding-notice',
  templateUrl: './funding-notice.html',
  imports: [FundingAssetList],
  host: { class: 'c21-notice', role: 'status' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FundingNotice {
  /** What the coin the action spends carries. */
  readonly assets = input.required<UtxoAssetDetail>();

  /** Test-id prefix for the asset lines and the sentence (`<prefix>-inscription`, `<prefix>-text`). */
  readonly testidPrefix = input.required<string>();

  /** The one action: "Choose another coin" (asset-notice) or "Choose a coin" (expert-required). */
  readonly actionLabel = input.required<string>();

  readonly chooseCoin = output<void>();
}
