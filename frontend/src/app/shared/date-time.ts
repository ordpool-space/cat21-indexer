import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { formatDateTime } from 'ordpool-sdk';

import { Clock } from './clock';

/**
 * A moment in the visitor's time zone: "today 14:32", on every other day
 * "2026-11-04 14:32". The title always has the full date.
 */
@Component({
  selector: 'app-date-time',
  template: `<time [attr.datetime]="date().toISOString()" [title]="shown().title">{{ shown().text }}</time>`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DateTime {
  private readonly clock = inject(Clock);

  /** An ISO text, milliseconds or a Date. */
  readonly at = input.required<string | number | Date>();

  readonly date = computed(() => new Date(this.at()));
  readonly shown = computed(() => formatDateTime(this.date(), this.clock.now()));
}
