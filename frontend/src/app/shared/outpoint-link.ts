import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { shortenOutpoint } from 'ordpool-sdk';

import { environment } from '../../environments/environment';

/**
 * A coin, shortened: the txid cut in the middle, the output number whole
 * ("1a2b3c4d…9e8f7a6b:0"). The full value stands in the title, and a tap opens
 * the transaction's page, which shows it, since a phone has no hover. It opens
 * in a new tab: the coin is named inside forms whose entries must survive.
 */
@Component({
  selector: 'app-outpoint-link',
  template: `<a [href]="href()" target="_blank" rel="noopener" [title]="full()"><code class="short-id" [title]="full()" [attr.data-testid]="testid()">{{ short() }}</code></a>`,
  styles: `a { color: inherit; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OutpointLink {
  readonly txid = input.required<string>();
  readonly vout = input.required<number>();
  readonly testid = input<string | null>(null);

  readonly full = computed(() => `${this.txid()}:${this.vout()}`);
  readonly short = computed(() => shortenOutpoint(this.full()));
  readonly href = computed(() => `${environment.ordpoolExplorer}/tx/${this.txid()}`);
}
