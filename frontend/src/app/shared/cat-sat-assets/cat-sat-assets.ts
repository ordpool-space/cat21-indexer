import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CatUtxoContent, catUtxoAssetLabel } from 'ordpool-sdk';

import { inscriptionReviewLink } from '../funding-asset-links';

/** One asset on the cat's sat, as this list renders it. */
interface SatAssetLink {
  key: string;
  kind: 'cat' | 'inscription';
  label: string;
  /** In-site route for a numbered cat, else null. */
  route: string | null;
  /** External link for everything else. */
  href: string | null;
}

/**
 * Everything that sits on the cat's sat and moves with it, named and linked,
 * shown before the person signs. The SDK reads the cat UTXO
 * (`catUtxoContent`) and lets a transfer, an offer or an accept through only
 * when every cat and inscription on it shares one sat, the way ord's own
 * `offer accept` decides it; those assets cannot be separated, so the page
 * says which ones go. A sat with the cat alone renders nothing. Labels come
 * from the SDK (`catUtxoAssetLabel`); a cat with a non-negative number links
 * to its page here, anything else to the transaction that created it. The sat number is not
 * shown, so a missing one can never become a link.
 */
@Component({
  selector: 'app-cat-sat-assets',
  templateUrl: './cat-sat-assets.html',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // No box of its own: the forms space their sections with a gap, and an empty
  // host would add one (a cat alone on its sat renders nothing).
  host: { style: 'display: contents' },
})
export class CatSatAssets {
  readonly content = input<CatUtxoContent | null>(null);
  /** The sentence before the list, worded for the page (who gets what). */
  readonly lead = input.required<string>();
  readonly testidPrefix = input.required<string>();

  readonly links = computed<SatAssetLink[]>(() =>
    (this.content()?.assets ?? []).map((a) => {
      // A cursed cat carries a negative number (cat21-ord numbers it -(n+1)),
      // and the indexer has no page for it: link its transaction instead.
      const numberedCat = a.kind === 'cat' && a.number !== null && a.number >= 0;
      return {
        key: a.id,
        kind: a.kind,
        label: catUtxoAssetLabel(a),
        route: numberedCat ? `/cat/${a.number}` : null,
        href: numberedCat ? null : inscriptionReviewLink(a.id),
      };
    }),
  );

  readonly show = computed(() => this.links().length > 1);
}
