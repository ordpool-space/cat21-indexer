import { ChangeDetectionStrategy, Component, computed, effect, inject, input } from '@angular/core';
import { CoinCardContentLine, SentenceCount, namedAssetLines } from 'ordpool-sdk';

import { AssetLine } from '../asset-line/asset-line';
import { cat21CoinLink } from '../coin-links';
import { RuneEtchingService } from '../rune-etching.service';

/**
 * The lists behind the counts of one SDK sentence ("12 inscriptions"), placed
 * directly beside that sentence, one per count and never merged with another
 * sentence's: 12 inscriptions for the miner and 12 for the recipient are two
 * lists. Each opens to the same lines as on a coin card. Where the coin
 * carries more than the scan lists, the page says so at the list. A sentence
 * that names everything has no counts and renders nothing here. One asset the
 * sentence names by its shortened id stands here with the full one, readable on
 * a phone too.
 */
@Component({
  selector: 'app-sentence-counts',
  template: `
    @for (list of lists(); track $index) {
      <div data-testid="sentence-count">
        <app-asset-line [line]="list.line" />
        @if (!list.complete) {
          <p class="sentence-count-incomplete" data-testid="sentence-count-incomplete">This coin carries more rare sats than listed here.</p>
        }
      </div>
    }
  `,
  styles: `
    :host { display: block; min-width: 0; font-size: var(--c21-fs-small); }
    :host:empty { display: none; }
    app-asset-line { overflow-wrap: anywhere; }
    .sentence-count-incomplete { margin: 0; }
  `,
  imports: [AssetLine],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SentenceCounts {
  private readonly runeEtching = inject(RuneEtchingService);

  readonly counts = input.required<readonly SentenceCount[]>();

  readonly lists = computed(() => {
    const etchings = this.runeEtching.etchings();
    const runeEtchingTxid = (name: string) => etchings.get(name) ?? null;
    const linkFor = cat21CoinLink(runeEtchingTxid);
    return this.counts().map(({ label, items, complete }) => {
      const lines = namedAssetLines(items, { linkFor, runeEtchingTxid });
      // One asset is no list: its own line, with the id in full.
      if (complete && lines.length === 1) return { line: { ...lines[0], text: items[0].name, parts: undefined }, complete };
      const line: CoinCardContentLine = { text: label, title: null, href: null, collapsed: true, items: lines };
      return { line, complete };
    });
  });

  constructor() {
    // A rune links to its etching, once that is known.
    effect(() => {
      const names = this.counts().flatMap((c) => (c.kind === 'rune' ? c.items.map((i) => i.id) : []));
      if (names.length > 0) this.runeEtching.resolve(names);
    });
  }
}
