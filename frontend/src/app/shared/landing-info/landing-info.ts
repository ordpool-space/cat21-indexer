import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import type { ToldSentence } from 'ordpool-sdk';

import { SentenceCounts } from '../sentence-counts/sentence-counts';

/**
 * What stays the wallet's own although the action touches it: the SDK's
 * information lines (`landingInfoDetails`), word for word, on mint the assets
 * under the new cat, on transfer and accept-bid the rare sats of the cat's
 * coin that come back. Never a checkbox and never in the warning style:
 * nothing of value leaves. Without a line it renders nothing.
 */
@Component({
  selector: 'app-landing-info',
  template: `
    @if (lines().length > 0) {
      <ul class="c21-hint" [attr.data-testid]="testidPrefix() + '-landing-info'">
        @for (line of lines(); track $index) {
          <li><span [attr.data-testid]="testidPrefix() + '-landing-info-line'">{{ line.text }}</span><app-sentence-counts [counts]="line.counts" [attr.data-testid]="testidPrefix() + '-landing-info-counts'" /></li>
        }
      </ul>
    }
  `,
  imports: [SentenceCounts],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // No box of its own: the forms space their sections with a gap, and an empty host would add one.
  host: { style: 'display: contents' },
})
export class LandingInfo {
  readonly lines = input.required<readonly ToldSentence[]>();
  /** Test-id prefix: `<prefix>-landing-info`, `-landing-info-line`, `-landing-info-counts`. */
  readonly testidPrefix = input.required<string>();
}
