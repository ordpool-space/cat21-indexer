import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { of, switchMap } from 'rxjs';
import { Cat21Service, PENDING_MINTS_INCOMPLETE_SENTENCE, PendingMintsReading } from 'ordpool-sdk';

import { DateTime } from '../date-time';
import { FeeRate } from '../format-pipes';
import { ShortenString } from '../shorten-string';

/** Without an address there is nothing to read. */
const NOTHING_WAITS: PendingMintsReading = { mints: [], complete: true };

/**
 * Lists CAT-21 mints currently sitting in the mempool addressed to
 * one of the supplied wallet addresses. Used in:
 *   - the wallet popover (passes [ordinalsAddress, paymentAddress])
 *   - /dashboard/cats above the confirmed-cats gallery (passes
 *     [ordinalsAddress])
 *
 * Subscribes to the SDK's polled feed for as long as this component
 * is mounted with at least one address; unmount or empty-array input
 * stops the polling chain.
 *
 * With nothing waiting it shows nothing, but only while the reading is
 * complete: when an address could not be read, the SDK's sentence says so,
 * above the mints of the last reading if there are any.
 */
@Component({
  selector: 'app-pending-cats',
  templateUrl: './pending-cats.html',
  styleUrl: './pending-cats.scss',
  imports: [DateTime, FeeRate, ShortenString],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PendingCats {
  private cat21 = inject(Cat21Service);

  readonly addresses = input<string[]>([]);

  /** Header text the consumer can override (default fits the wallet-popover voice). */
  readonly heading = input<string>('Your pending cats');

  /** Where on cat21.space a mint's txid links. ordpool.space owns the tx-detail page. */
  readonly txLinkBase = 'https://ordpool.space/tx/';

  protected readonly incompleteSentence = PENDING_MINTS_INCOMPLETE_SENTENCE;

  // toObservable bridges the addresses input signal to an observable
  // stream; switchMap stops the previous polling chain and starts a
  // fresh one whenever the address set changes (e.g. when the user
  // disconnects + reconnects with a different wallet, that's the
  // semantic the user explicitly called out).
  readonly reading = toSignal(
    toObservable(this.addresses).pipe(
      switchMap((addresses) =>
        addresses.length === 0 ? of(NOTHING_WAITS) : this.cat21.pendingMints$(addresses),
      ),
    ),
    { initialValue: NOTHING_WAITS },
  );
}
