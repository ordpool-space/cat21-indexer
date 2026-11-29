import { Signal, signal } from '@angular/core';

/**
 * Whether the person asked for a form's coin list (HQ FORM-CONCEPT.md:
 * "Change" in the cost line is the one way in, the notice's action another).
 * Each form ORs this with the states that open the list by themselves.
 *
 * Folding the list away withdraws the request: the list stays closed until
 * "Change" asks again, and in the clean state its fold leaves the form with it.
 */
export class CoinListRequest {
  private readonly asked = signal(false);
  readonly requested: Signal<boolean> = this.asked.asReadonly();

  /** "Change" or the notice's action. */
  readonly open = (): void => this.asked.set(true);

  /** The list's `<details>` (toggle): a fold closed by the person withdraws the request. */
  readonly onToggle = (event: Event): void => {
    if (!(event.target as HTMLDetailsElement).open) this.asked.set(false);
  };
}
