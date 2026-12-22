import { computed, Injectable, signal } from '@angular/core';
import { defer, finalize, Observable } from 'rxjs';

/**
 * Where an open wallet request stands, shared by the page that asked, the
 * notice beside its button and the route guard. One for the whole app: the
 * page that asks is held until the outcome, so no second page can ask.
 */
@Injectable({ providedIn: 'root' })
export class WalletAsk {
  private readonly sends = signal(0);
  /** The wallet has signed and the result is on its way out: it can no longer be cancelled in the wallet. */
  readonly sending = computed(() => this.sends() > 0);

  /** How often the person tried to leave during the open request. The notice answers each try. */
  readonly leaveAttempts = signal(0);

  /** Marks `work` (the broadcast, or the post to the orderbook) as sending while it runs. */
  whileSending<T>(work: Observable<T>): Observable<T> {
    return defer(() => {
      this.sends.update((n) => n + 1);
      return work.pipe(finalize(() => this.sends.update((n) => n - 1)));
    });
  }

  /** Orchestrator ports whose `broadcast` counts as sending. */
  markSending<P extends { broadcast(signedTxHex: string): Promise<unknown> }>(ports: P): P {
    const broadcast: P['broadcast'] = async (hex) => {
      this.sends.update((n) => n + 1);
      try {
        return await ports.broadcast(hex);
      } finally {
        this.sends.update((n) => n - 1);
      }
    };
    return { ...ports, broadcast };
  }
}
