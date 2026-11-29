import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { CoinCardContentLine } from 'ordpool-sdk';

import { identifierParts } from '../identifier-parts';

/** Which asset a line names, for its test id. */
export type AssetLineKind = 'inscription' | 'rune' | 'cat' | 'raresat';

/**
 * The asset lines of the funding notice, the SDK's verbatim (the coin card
 * shows the same lines): "Inscription 6fb976ab…442799i0", "Rune
 * UNCOMMON•GOODS 1", "Cat #1385", "Uncommon sat from block 73". Each line
 * links where the SDK says, with the full value in its title.
 */
@Component({
  selector: 'app-funding-asset-list',
  templateUrl: './funding-asset-list.html',
  styleUrl: './funding-asset-list.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FundingAssetList {
  readonly lines = input.required<CoinCardContentLine[]>();

  /** The kind of each line, in order; each line's link or label is `<prefix>-<kind>`. */
  readonly kinds = input.required<AssetLineKind[]>();

  readonly testidPrefix = input.required<string>();

  /** Shortened identifiers stay whole inside the SDK's line text. */
  readonly textParts = identifierParts;
}
