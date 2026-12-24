import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/**
 * A sentence of the SDK, character for character, that may break before the
 * bracketed dollars of an amount. The SDK joins "21 000 sats ($13.65)" with
 * no-break spaces throughout; on a narrow screen that is wider than the line.
 */
@Component({
  selector: 'app-amount-text',
  template: `@for (part of parts(); track $index) {@if (!$first) {<wbr>}{{ part }}}`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AmountText {
  readonly text = input.required<string>();

  protected readonly parts = computed(() => this.text().split(/(?<=\u00a0)(?=\()/));
}
