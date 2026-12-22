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
  /** External link for an inscription; null for a cat. */
  href: string | null;
}

/**
 * Everything that sits on the cat's coin and moves with it, named and linked,
 * shown before the person signs. The SDK reads the cat UTXO
 * (`catUtxoContent`). A transfer moves the whole coin: what sits on another
 * sat of it goes along, to an own address as it is, to anyone else once the
 * person confirmed it, so its lead speaks of the coin. A
 * bid and an accept name every item on the coin, as ord's `offer accept`
 * requires, and take a coin only when every item sits at offset 0 (SDK
 * `offset-not-zero`), so there everything shares the first sat and their lead
 * speaks of the sat. The page says which ones go. A sat with
 * the cat alone renders nothing. Labels come
 * from the SDK (`catUtxoAssetLabel`); a numbered cat links to its page here,
 * a cat without a number to its sat's page here, an inscription to the
 * transaction that created it. A cat with neither is plain text.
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
      if (a.kind === 'inscription') {
        return { key: a.inscriptionId, kind: a.kind, label: catUtxoAssetLabel(a), route: null, href: inscriptionReviewLink(a.inscriptionId) };
      }
      // A cat links to its page by number, or to the sat it rides when the
      // number is unknown (the sat page names every cat on it); a cat's id
      // is its mint txid and never a link label.
      const route = a.number !== null ? `/cat/${a.number}` : a.sat !== null ? `/sat/${a.sat}` : null;
      return { key: a.catId, kind: a.kind, label: catUtxoAssetLabel(a), route, href: null };
    }),
  );

  readonly show = computed(() => this.links().length > 1);
}
