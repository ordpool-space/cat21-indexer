import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { BROADCAST_OUTCOME_UNKNOWN_LEAD, BroadcastOutcomeUnknownError, HISTORY_ACTION_LABELS, historySentence, TxChainStatus } from 'ordpool-sdk';
import { catchError, defer, exhaustMap, finalize, Observable, of, scan, startWith, switchMap, takeWhile, timer } from 'rxjs';

import { environment } from '../../../environments/environment';
import { txStatus } from '../tx-status';

/** How often the node is asked again. */
export const ASK_AGAIN_MS = 15_000;

/** How long the node says "not known" before the page says that the transaction was probably not sent. */
export const PROBABLY_NOT_SENT_MS = 120_000;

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

/** The node's latest answer, when it came, and for how long the node has been saying `missing`. */
interface Heard {
  answer: Answer;
  at: number;
  missingMs: number;
}

const ASKING: Heard = { answer: 'asking', at: 0, missingMs: 0 };

/**
 * Only the time between two `missing` answers in a row counts: while the node
 * cannot be asked nothing is known, so that time stands still. Any other
 * answer starts the count over.
 */
function hear(before: Heard, answer: Answer): Heard {
  const at = Date.now();
  if (answer === 'unavailable') return { answer, at, missingMs: before.missingMs };
  if (answer !== 'missing') return { answer, at, missingMs: 0 };
  return { answer, at, missingMs: before.missingMs + (before.answer === 'missing' ? at - before.at : 0) };
}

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
  /**
   * Sends the same signed transaction again and emits why it did not go out,
   * null once the node has it. Only a page that keeps the transaction has one.
   */
  readonly sendAgain = input<((txid: string) => Observable<string | null>) | null>(null);
  /** The transaction is out and the person wants to go on. */
  readonly startOver = output<void>();

  protected readonly lead = BROADCAST_OUTCOME_UNKNOWN_LEAD;
  protected readonly unavailable = historySentence({ kind: 'cat-mint', status: 'pending' }, 'unavailable').sentence;

  private readonly heard = toSignal(
    toObservable(this.txid).pipe(switchMap((txid) => (txid === null ? of(ASKING) : this.answers(txid)))),
    { initialValue: ASKING },
  );
  protected readonly answer = computed(() => this.heard().answer);
  protected readonly probablyNotSent = computed(() => this.answer() === 'missing' && this.heard().missingMs >= PROBABLY_NOT_SENT_MS);
  protected readonly sent = computed(() => this.answer() === 'mempool' || this.answer() === 'confirmed');
  protected readonly sendAgainLabel = HISTORY_ACTION_LABELS.resend;
  protected readonly sending = signal(false);
  protected readonly refused = signal<string | null>(null);
  protected readonly href = computed(() => `${environment.ordpoolExplorer}/tx/${this.txid()}`);

  protected send(txid: string): void {
    const again = this.sendAgain();
    if (!again || this.sending()) return;
    this.sending.set(true);
    this.refused.set(null);
    again(txid).pipe(finalize(() => this.sending.set(false))).subscribe({
      next: (why) => this.refused.set(why),
      error: () => this.refused.set(this.unavailable),
    });
  }

  private answers(txid: string) {
    return timer(0, ASK_AGAIN_MS).pipe(
      exhaustMap(() => defer(() => this.ask(txid)).pipe(catchError(() => of<Answer>('unavailable')))),
      takeWhile((answer) => answer !== 'confirmed', true),
      scan(hear, ASKING),
      startWith(ASKING),
    );
  }
}
