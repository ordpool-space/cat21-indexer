import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, output, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { BROADCAST_OUTCOME_UNKNOWN_LEAD, BroadcastOutcomeUnknownError, HISTORY_ACTION_LABELS, HistoryFinding, historySentence, TxChainStatus } from 'ordpool-sdk';
import { catchError, defer, exhaustMap, finalize, map, Observable, of, startWith, switchMap, takeWhile, tap, timer } from 'rxjs';

import { environment } from '../../../environments/environment';
import { SendNamedByForm } from '../open-sends/open-sends.service';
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

/** What the SDK finds out about a kept transaction, and its sentence for that. */
export interface KeptWord {
  finding: HistoryFinding;
  sentence: string;
}

/** The transaction in this browser's history: a page that keeps it can have it looked into and sent again. */
export interface KeptTransaction {
  /** Asks the index who spent its coins, and Bitcoin Core whether it would take it. Null when the history does not hold it. */
  check(txid: string): Observable<KeptWord | null>;
  /** Sends the same signed transaction again. Emits why it did not go out, null once the node has it. */
  sendAgain(txid: string): Observable<string | null>;
}

/** The node's latest answer, when it came, for how long the node has been saying `missing`, and what a check of the kept transaction then found. */
interface Heard {
  answer: Answer;
  at: number;
  missingMs: number;
  word?: KeptWord | null;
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

const isMissingLong = ({ answer, missingMs }: Heard): boolean => answer === 'missing' && missingMs >= PROBABLY_NOT_SENT_MS;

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
  /** Null on a page that never keeps its transaction. */
  readonly kept = input<KeptTransaction | null>(null);
  /** The transaction is out and the person wants to go on. */
  readonly startOver = output<void>();

  protected readonly lead = BROADCAST_OUTCOME_UNKNOWN_LEAD;
  protected readonly unavailable = historySentence({ kind: 'cat-mint', status: 'pending' }, 'unavailable').sentence;

  private readonly heard = toSignal(
    toObservable(this.txid).pipe(switchMap((txid) => (txid === null ? of(ASKING) : this.answers(txid)))),
    { initialValue: ASKING },
  );
  protected readonly answer = computed(() => this.heard().answer);
  private readonly missingLong = computed(() => isMissingLong(this.heard()));
  /** False too when the check did not find it in the history: a full or blocked browser storage takes no entry. */
  protected readonly isKept = computed(() => this.kept() !== null && this.heard().word !== null);
  /**
   * Around a block the index can miss a transaction that is out. A kept one is
   * therefore called not sent only once the SDK's check says so too.
   */
  protected readonly probablyNotSent = computed(() => this.missingLong() && (!this.isKept() || this.heard().word?.finding === 'missing'));
  /** Another transaction spends a coin of the kept one: the SDK's sentence. */
  protected readonly replaced = computed(() => {
    const word = this.heard().word;
    return this.missingLong() && (word?.finding === 'replaced-unconfirmed' || word?.finding === 'replaced-confirmed') ? word.sentence : null;
  });
  protected readonly sent = computed(() => this.answer() === 'mempool' || this.answer() === 'confirmed');
  protected readonly sendAgainLabel = HISTORY_ACTION_LABELS.resend;
  protected readonly sending = signal(false);
  protected readonly refused = signal<string | null>(null);
  protected readonly href = computed(() => `${environment.ordpoolExplorer}/tx/${this.txid()}`);

  constructor() {
    const { current } = inject(SendNamedByForm);
    effect(() => current.set({ txid: this.txid() }));
    inject(DestroyRef).onDestroy(() => current.set(null));
  }

  protected send(txid: string): void {
    const kept = this.kept();
    if (!kept || this.sending()) return;
    this.sending.set(true);
    this.refused.set(null);
    kept.sendAgain(txid).pipe(finalize(() => this.sending.set(false))).subscribe({
      next: (why) => this.refused.set(why),
      error: () => this.refused.set(this.unavailable),
    });
  }

  private answers(txid: string): Observable<Heard> {
    return defer(() => {
      let before = ASKING;
      return timer(0, ASK_AGAIN_MS).pipe(
        exhaustMap(() => defer(() => this.ask(txid)).pipe(
          catchError(() => of<Answer>('unavailable')),
          map((answer) => hear(before, answer)),
          switchMap((heard) => this.lookedInto(txid, heard)),
        )),
        tap((heard) => { before = heard; }),
        takeWhile(({ answer }) => answer !== 'confirmed', true),
        startWith(ASKING),
      );
    });
  }

  /** A check that fails says nothing: the next round asks again. */
  private lookedInto(txid: string, heard: Heard): Observable<Heard> {
    const kept = this.kept();
    if (!kept || !isMissingLong(heard)) return of(heard);
    return defer(() => kept.check(txid)).pipe(map((word) => ({ ...heard, word })), catchError(() => of(heard)));
  }
}
