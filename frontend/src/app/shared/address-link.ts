import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { ShortenString } from './shorten-string';

/** An address, shortened, the full one in the title and on the address page a tap opens (in a new tab, since it is named inside forms whose entries must survive). */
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
