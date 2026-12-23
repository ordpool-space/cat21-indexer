import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { HISTORY_ACTION_LABELS, PENDING_MINTS_INCOMPLETE_SENTENCE } from 'ordpool-sdk';
import { distinctUntilChanged, finalize, Observable, of, switchMap } from 'rxjs';

import { environment } from '../../../environments/environment';
import { DateTime } from '../date-time';
import { ShortenString } from '../shorten-string';
import { WaitingMint, WaitingMints, WaitingMintsService, WaitingState, WalletAddresses } from '../waiting-mints.service';

const NOTHING_WAITS: WaitingMints = { mints: [], complete: true, unreadable: 0 };

interface Problem { txid: string; state: WaitingState; text: string }

const TITLES: Record<WaitingState, string> = {
  'waiting': 'Waiting for a block',
  'unavailable': 'Not checked',
  'missing': 'Not found',
  'replaced-unconfirmed': 'Coin used twice',
  'replaced-confirmed': 'Cannot be confirmed',
  'confirmed': 'Confirmed',
};

/** The sleeping cat stands for a mint that may still get its block; nothing is claimed about how the cat will look. */
const PICTURES: Record<WaitingState, 'cat' | 'none' | 'done'> = {
  'waiting': 'cat',
  'unavailable': 'cat',
  'missing': 'none',
  'replaced-unconfirmed': 'none',
  'replaced-confirmed': 'none',
  'confirmed': 'done',
};

/**
 * The wallet's mints that are not among its cats yet, each with where it
 * stands. On "My cats" with what the person can do; `compact` in the wallet
 * menu, where a row that needs a decision leads to that page.
 *
 * With nothing on its way it shows nothing, but only while everything could be
 * read: otherwise the SDK's sentence says so.
 */
@Component({
  selector: 'app-pending-cats',
  templateUrl: './pending-cats.html',
  styleUrl: './pending-cats.scss',
  imports: [DateTime, RouterLink, ShortenString],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.compact]': 'compact()' },
})
export class PendingCats {
  private readonly waiting = inject(WaitingMintsService);

  readonly wallet = input.required<WalletAddresses | null>();
  readonly compact = input(false);
  /** The cats listed below this list, as cat21-ord names them (`<txid>i0`); null where no such list follows. */
  readonly listed = input<readonly string[] | null>(null);

  protected readonly incompleteSentence = PENDING_MINTS_INCOMPLETE_SENTENCE;
  protected readonly labels = HISTORY_ACTION_LABELS;
  protected readonly titles = TITLES;
  protected readonly pictures = PICTURES;
  protected readonly txLinkBase = `${environment.ordpoolExplorer}/tx/`;

  /** The mint being sent again or taken off the list. */
  protected readonly busy = signal<string | null>(null);
  /** The last id a person wanted to copy; where the browser did not copy it, the full id is shown. */
  protected readonly copied = signal<{ txid: string; ok: boolean } | null>(null);

  private readonly read = toSignal(
    toObservable(this.wallet).pipe(
      distinctUntilChanged((a, b) => a?.ordinalsAddress === b?.ordinalsAddress && a?.paymentAddress === b?.paymentAddress),
      switchMap((wallet) => (wallet ? this.waiting.of(wallet) : of(NOTHING_WAITS))),
    ),
    { initialValue: NOTHING_WAITS },
  );
  protected readonly reading = computed(() => {
    const read = this.read();
    return { ...read, mints: read.mints.filter((mint) => !this.arrived(mint)) };
  });

  /** Why the last action did not work. It speaks of the row as it was then, so it goes with the row's state. */
  protected readonly problem = linkedSignal<WaitingMints, Problem | null>({
    source: this.reading,
    computation: ({ mints }, before) => {
      const problem = before?.value;
      return problem && mints.some(({ txid, state }) => txid === problem.txid && state === problem.state) ? problem : null;
    },
  });
  /** The wallet menu can stand open over "My cats": each list names its own heading. */
  protected readonly titleId = computed(() => (this.compact() ? 'pending-cats-menu-title' : 'pending-cats-title'));

  /** The cat has its place: in the list below, with somebody else, or, where no list follows, in cat21-ord. */
  private arrived({ txid, state, holder }: WaitingMint): boolean {
    const listed = this.listed();
    if (listed?.includes(`${txid}i0`)) return true;
    if (state !== 'confirmed' || holder === undefined) return false;
    return listed === null || holder !== this.wallet()?.ordinalsAddress;
  }

  protected act({ txid, action, state }: WaitingMint): void {
    if (this.busy() !== null) return;
    this.busy.set(txid);
    this.problem.set(null);
    const work: Observable<string | null> = action === 'resend' ? this.waiting.sendAgain(txid) : this.waiting.remove(txid);
    work.pipe(finalize(() => this.busy.set(null))).subscribe({
      next: (text) => { if (text) this.problem.set({ txid, state, text }); },
      error: () => this.problem.set({ txid, state, text: this.incompleteSentence }),
    });
  }

  protected copy(txid: string): void {
    // Without a secure page there is no clipboard, and a browser may refuse.
    const written = navigator.clipboard?.writeText(txid) ?? Promise.reject(new Error('no clipboard'));
    written.then(() => this.copied.set({ txid, ok: true }), () => this.copied.set({ txid, ok: false }));
  }
}
