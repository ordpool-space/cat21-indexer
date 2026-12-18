import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { CoinCardContentLine } from 'ordpool-sdk';

import { AssetPart } from '../asset-part/asset-part';

/** Which asset a line names, for its test id; `incomplete` is the line that says the rest could not be checked. */
export type AssetLineKind = 'inscription' | 'rune' | 'cat' | 'raresat' | 'incomplete';

/**
 * The asset lines of the funding notice, the SDK's `assetLines` (the coin
 * card shows the same lines): "Inscription 6fb976ab…442799i0", "Rune
 * UNCOMMON•GOODS 1", "Cat #1385", "Uncommon sat from block 73". Each line
 * links where the SDK says, with the full value in its title. A line with
 * SDK `parts` sets its identifier in the monospace face (AssetPart); the SDK
 * alone decides which line has one.
 */
@Component({
  selector: 'app-funding-asset-list',
  templateUrl: './funding-asset-list.html',
  styleUrl: './funding-asset-list.scss',
  imports: [AssetPart],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FundingAssetList {
  readonly lines = input.required<CoinCardContentLine[]>();

  /** The kind of each line, in order; each line's link or label is `<prefix>-<kind>`. */
  readonly kinds = input.required<AssetLineKind[]>();

  readonly testidPrefix = input.required<string>();
}
