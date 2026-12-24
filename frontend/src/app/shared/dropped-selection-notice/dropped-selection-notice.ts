import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { DroppedSelection, droppedPickLine } from 'ordpool-sdk';

/**
 * Why the coin the person picked is not the coin the action spends, read off
 * the orchestrator snapshot's `droppedSelection`, in the SDK's words
 * (`droppedPickLine`): `gone`, `below-requirement`, `contents-changed`,
 * `scan-failed` or `not-scanned`. The SDK decides the drop (`describeFundingPick`) and words
 * it; this renders the line and adds nothing. Without it the page shows the
 * coin it will spend, which is correct about the spend and silent about the
 * swap. Rendered inline, inside the page's own warning container, on mint,
 * transfer and place-bid.
 */
@Component({
  selector: 'app-dropped-selection-notice',
  templateUrl: './dropped-selection-notice.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DroppedSelectionNotice {
  readonly dropped = input.required<DroppedSelection>();

  readonly line = computed(() => droppedPickLine(this.dropped()));
}
