import { DOCUMENT } from '@angular/common';
import { inject, Injectable, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { defer, fromEvent, merge, repeat, timer } from 'rxjs';

/** Milliseconds until the visitor's next calendar day. */
function untilMidnight(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
}

/**
 * The current day for texts that say "today". `now` changes when the calendar
 * day does, so a page left open past midnight writes the date of yesterday. A
 * sleeping device runs no timer, so the day is also read when the page is
 * looked at again.
 */
@Injectable({ providedIn: 'root' })
export class Clock {
  private readonly current = signal(new Date(), { equal: (a, b) => a.toDateString() === b.toDateString() });
  readonly now = this.current.asReadonly();

  constructor() {
    merge(defer(() => timer(untilMidnight())).pipe(repeat()), fromEvent(inject(DOCUMENT), 'visibilitychange'))
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.current.set(new Date()));
  }
}
