import { Signal, signal } from '@angular/core';
import { COST_LINE_LABELS } from 'ordpool-sdk';

/**
 * Whether the person asked for a form's coin list (HQ FORM-CONCEPT.md:
 * "Change" in the cost line is the one way in, the notice's action another).
 * Each form ORs this with the states that open the list by themselves. The
 * list has a heading and no fold, so once asked for it stays.
 */
export class CoinListRequest {
  private readonly asked = signal(false);
  readonly requested: Signal<boolean> = this.asked.asReadonly();

  /** The list's heading, the SDK's ("Pay from"). */
  readonly title = COST_LINE_LABELS.payFromHeading;

  /** "Change" or the notice's action. */
  readonly open = (): void => this.asked.set(true);
}
