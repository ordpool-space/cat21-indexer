import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import { ordAddressProblem } from './ord-address-problem';

/**
 * What a page shows when ord could not list an address's cats: a sentence
 * for the cause instead of an empty list, and a "Try again" button where
 * trying again can help (ord busy or a failed request, not an address with
 * more outputs than ord lists at once).
 */
@Component({
  selector: 'app-ord-address-notice',
  templateUrl: './ord-address-notice.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OrdAddressNotice {
  /** The resource error. */
  readonly error = input.required<unknown>();
  /** Prefix of the data-testid, one per page. */
  readonly testidPrefix = input.required<string>();
  readonly retry = output<void>();

  readonly problem = computed(() => ordAddressProblem(this.error()));
}
