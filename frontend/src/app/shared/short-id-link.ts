import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { shortenOutpoint } from 'ordpool-sdk';

import { environment } from '../../environments/environment';
import { ShortenString } from './shorten-string';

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

/** An address, shortened, the full one in the title and on the address page a tap opens (in a new tab, as above). */
@Component({
  selector: 'app-address-link',
  template: `<a [routerLink]="['/address', address()]" target="_blank" rel="noopener" [title]="address()"><code class="short-id" [title]="address()">{{ address() | shortenString }}</code></a>`,
  styles: `a { color: inherit; }`,
  imports: [RouterLink, ShortenString],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AddressLink {
  readonly address = input.required<string>();
}
