import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { BROADCAST_OUTCOME_UNKNOWN_LEAD, BroadcastOutcomeUnknownError, historySentence, TxChainStatus } from 'ordpool-sdk';
import { catchError, defer, exhaustMap, of, startWith, switchMap, takeWhile, timer } from 'rxjs';

import { environment } from '../../../environments/environment';
import { txStatus } from '../tx-status';

/** How often the node is asked again. */
export const ASK_AGAIN_MS = 15_000;

/**
 * A signed transaction whose sending ended without a clear answer. The page
 * holds one of these: as long as it is open, the page offers no button that
 * would have the wallet sign a second transaction.
 */
export class UnsureSend {
  private readonly state = signal<{ txid: string | null } | null>(null);
  /** The transaction that may be out; its txid is null when it could not be read. */
  readonly open = this.state.asReadonly();

  /** Takes a failed send in when its outcome is not known. Every other failure changes nothing. */
  take(err: unknown): void {
    if (err instanceof BroadcastOutcomeUnknownError) this.state.set({ txid: err.signedTx?.txid ?? null });
  }

  clear(): void {
    this.state.set(null);
  }
}

type Answer = TxChainStatus | 'asking' | 'unavailable';

/**
 * Says that a transaction may have been sent, names it, and asks our node for
 * it until a block has it. Once the node knows it, the page can start over.
 */
@Component({
  selector: 'app-unsure-send',
  templateUrl: './unsure-send.html',
  styleUrl: './unsure-send.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UnsureSendNotice {
  private readonly ask = inject(txStatus);

  readonly txid = input.required<string | null>();
  /** The transaction is out and the person wants to go on. */
  readonly startOver = output<void>();

  protected readonly lead = BROADCAST_OUTCOME_UNKNOWN_LEAD;
  protected readonly unavailable = historySentence({ kind: 'cat-mint', status: 'pending' }, 'unavailable').sentence;

  protected readonly answer = toSignal(
    toObservable(this.txid).pipe(switchMap((txid) => (txid === null ? of<Answer>('asking') : this.answers(txid)))),
    { initialValue: 'asking' as Answer },
  );
  protected readonly sent = computed(() => this.answer() === 'mempool' || this.answer() === 'confirmed');
  protected readonly href = computed(() => `${environment.ordpoolExplorer}/tx/${this.txid()}`);

  private answers(txid: string) {
    return timer(0, ASK_AGAIN_MS).pipe(
      exhaustMap(() => defer(() => this.ask(txid)).pipe(catchError(() => of<Answer>('unavailable')))),
      takeWhile((answer) => answer !== 'confirmed', true),
      startWith<Answer>('asking'),
    );
  }
}
