import { ChangeDetectionStrategy, Component, computed, effect, inject, input } from '@angular/core';
import { UtxoAssetDetail } from 'ordpool-sdk';

import { catAssetLinks } from '../cat-asset-links';
import { inscriptionReviewLink, runeEtchingReviewLink } from '../funding-asset-links';
import { rareSatLabel } from '../rare-sat-label';
import { RuneEtchingService } from '../rune-etching.service';
import { ShortenString } from '../shorten-string';

/**
 * The named assets on one funding coin, one line per kind: inscriptions linked
 * to the transaction that created them, cats as `Cat #N` linked to their page
 * (`catAssetLinks`), runes linked to their
 * etching once it resolves (plain text until then), the rare sat by its sat
 * number. Rendered inside the asset notice (the wallet proceeds) and the
 * expert-required warning (the wallet blocks) on mint, transfer and
 * make-offer, so the person reads the same identities in both places.
 *
 * The detail comes from the SDK's funding recommendation (`recommended.assets`),
 * never from a second scan of the coin.
 */
@Component({
  selector: 'app-funding-asset-list',
  templateUrl: './funding-asset-list.html',
  styleUrl: './funding-asset-list.scss',
  imports: [ShortenString],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FundingAssetList {
  private runeEtching = inject(RuneEtchingService);

  readonly assets = input.required<UtxoAssetDetail>();

  /** `data-testid` prefix; each line's link or label is `<prefix>-inscription`, `-rune`, `-cat`, `-raresat`. */
  readonly testidPrefix = input.required<string>();

  readonly inscriptionReviewLink = inscriptionReviewLink;
  readonly rareSatLabel = rareSatLabel;

  /** The cats on the coin as `Cat #N` links, or the sat-link fallback when unnumbered. */
  readonly catLinks = computed(() => catAssetLinks(this.assets()));

  constructor() {
    // Resolve the rune etchings when the list appears, not per render. The
    // service is idempotent and caches settled answers.
    effect(() => {
      const names = this.assets().runeNames;
      if (names.length > 0) {
        this.runeEtching.resolve(names);
      }
    });
  }

  /** Etching-tx link for a rune once its name has resolved, else null (plain text). */
  runeEtchingHref(name: string): string | null {
    const txid = this.runeEtching.etchings().get(name);
    return txid ? runeEtchingReviewLink(txid, name) : null;
  }
}
