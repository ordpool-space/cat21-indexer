import { computed, DestroyRef, inject, Injectable, InjectionToken, Injector, signal } from '@angular/core';
import { OpenSend, OpenSends, outpointKey } from 'ordpool-sdk';

import { historyNode } from '../waiting-mints.service';

/** What this loaded page sent, or may have sent: one object for every form on it. */
export const openSends = new InjectionToken<OpenSends>('openSends', {
  providedIn: 'root',
  factory: () => {
    // The node is needed only once something is open.
    const injector = inject(Injector);
    return new OpenSends(() => injector.get(historyNode));
  },
});

/**
 * The transaction a form on screen already speaks about (`UnsureSendNotice`),
 * so that it does not stand on the page twice. `null` while no form does.
 */
@Injectable({ providedIn: 'root' })
export class SendNamedByForm {
  readonly current = signal<{ readonly txid: string | null } | null>(null);
}

/** The page's open sends as signals. */
@Injectable({ providedIn: 'root' })
export class OpenSendsService {
  private readonly sends = inject(openSends);
  private readonly inForm = inject(SendNamedByForm).current;
  private readonly list = signal<readonly OpenSend[]>([]);

  /** What the note above every view shows: all but the send a form on screen speaks about. */
  readonly shown = computed(() => {
    const form = this.inForm();
    if (form === null) return this.list();
    // The newest without a txid is the one the form has just reported.
    const named = this.list().find((send) => send.state !== 'replaced' && send.txid === form.txid);
    return this.list().filter((send) => send !== named);
  });

  constructor() {
    inject(DestroyRef).onDestroy(this.sends.subscribe((list) => this.list.set(list)));
  }

  /** Whether an open send spends this coin and can still go through. */
  spends(coin: { txid: string; vout: number }): boolean {
    const outpoint = outpointKey(coin);
    return this.list().some((send) => send.state !== 'replaced' && send.coins.includes(outpoint));
  }

  /** Always closes: only an inscribe can hold the only copy of a transaction, and this site has none. */
  close(id: string): void {
    this.sends.close(id);
  }
}
