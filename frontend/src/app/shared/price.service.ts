import { HttpClient } from '@angular/common/http';
import { DOCUMENT, inject, Injectable } from '@angular/core';
import { catchError, concat, defer, distinctUntilChanged, EMPTY, fromEvent, map, Observable, of, repeat, shareReplay, startWith, switchMap, tap, timer } from 'rxjs';

import { environment } from '../../environments/environment';

interface PriceResponse {
  /** When the backend read the rates, in unix seconds. */
  time?: number;
  USD?: number;
}

const MINUTE = 60_000;
/** Between two requests while the page is visible. */
export const ASK_RATE_MS = 10 * MINUTE;
/** After a request that brought no rate. */
export const ASK_RATE_AGAIN_MS = MINUTE;
/** A rate read longer ago than this counts as none. */
export const RATE_TOO_OLD_MS = 180 * MINUTE;

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/**
 * What one BTC is worth in USD, for the dollar half beside every amount of
 * sats, from `<mempoolApiUrl>/api/v1/prices` (our own ordpool-backend).
 *
 * Null whenever there is no rate to trust, and the dollar half is then left
 * out: on regtest (empty `mempoolApiUrl`, nothing is asked), while the backend
 * has no rate itself (it answers `USD: -1` after a start), and once the rate is
 * too old. The rate is for reading only: no limit, warning or signature depends
 * on it, and nothing waits for it.
 */
@Injectable({ providedIn: 'root' })
export class PriceService {
  private readonly http = inject(HttpClient);
  private readonly document = inject(DOCUMENT);
  private readonly base = environment.mempoolApiUrl;

  private last: { usd: number; readAt: number } | null = null;
  /** When the next request is due. It outlives the listeners, so going from page to page asks no sooner. */
  private due = 0;

  /** One request at a time, for all listeners together, and none without a listener. */
  private readonly rate = defer(() => this.visible()).pipe(
    switchMap((visible, change) => (visible ? this.whileVisible(change > 0) : EMPTY)),
    // An unanswered page still loses its rate the moment it is too old.
    switchMap(() => {
      const left = this.last ? this.last.readAt + RATE_TOO_OLD_MS - Date.now() : 0;
      return this.last && left > 0 ? concat(of(this.last.usd), timer(left).pipe(map(() => null))) : of(null);
    }),
    distinctUntilChanged(),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  getBtcUsd(): Observable<number | null> {
    return this.base ? this.rate : of(null);
  }

  private visible(): Observable<boolean> {
    return fromEvent(this.document, 'visibilitychange').pipe(
      startWith(null),
      map(() => this.document.visibilityState !== 'hidden'),
      distinctUntilChanged(),
    );
  }

  /** Emits after every change of `last`, the first time at once. A tab that comes back asks right away. */
  private whileVisible(cameBack: boolean): Observable<unknown> {
    const asked = timer(cameBack ? 0 : Math.max(0, this.due - Date.now())).pipe(
      switchMap(() => this.ask().pipe(repeat({ delay: () => timer(this.due - Date.now()) }))),
    );
    return asked.pipe(startWith(null));
  }

  /** A failed request leaves the last rate standing. */
  private ask(): Observable<unknown> {
    return defer(() => this.http.get<PriceResponse | null>(`${this.base}/api/v1/prices`)).pipe(
      catchError(() => of(null)),
      tap((answer) => {
        const read = positive(answer?.USD) && positive(answer.time);
        if (read) this.last = { usd: answer.USD!, readAt: answer.time! * 1000 };
        this.due = Date.now() + (read ? ASK_RATE_MS : ASK_RATE_AGAIN_MS);
      }),
    );
  }
}
