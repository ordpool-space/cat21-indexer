import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { AssetConsentRequest } from 'ordpool-sdk';

/**
 * The confirmation for an SDK `AssetConsentRequest`: one checkbox, its label
 * the request's `statements`, word for word and one line each, as the SDK
 * consumer note requires (no shortening, no own text). The page owns whether
 * the box is ticked and hands each change to the orchestrator
 * (`setAssetConsents`); the box is never ticked by default, and a request with
 * a new token starts unticked again because the page keys its state on the
 * token. The page places it above its button.
 */
@Component({
  selector: 'app-asset-consent',
  template: `
    <label class="asset-consent" [attr.data-testid]="testidPrefix() + '-consent'">
      <input type="checkbox" [checked]="checked()" (change)="checkedChange.emit($any($event.target).checked)"
             [attr.data-testid]="testidPrefix() + '-consent-box'" />
      <span class="asset-consent-statements">
        @for (statement of request().statements; track $index) {
          <span class="asset-consent-statement" [attr.data-testid]="testidPrefix() + '-consent-statement'">{{ statement }}</span>
        }
      </span>
    </label>
  `,
  styles: `
    .asset-consent { display: flex; gap: 0.5rem; align-items: flex-start; cursor: pointer; }
    .asset-consent input { margin-top: 0.3rem; flex: 0 0 auto; }
    .asset-consent-statement { display: block; }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AssetConsent {
  /** What the SDK asks the person to confirm. */
  readonly request = input.required<AssetConsentRequest>();

  /** Whether the person ticked the box for this request's token. */
  readonly checked = input.required<boolean>();

  /** Test-id prefix: `<prefix>-consent`, `-consent-box`, `-consent-statement`. */
  readonly testidPrefix = input.required<string>();

  readonly checkedChange = output<boolean>();
}

/**
 * The page side of one checkbox: which request token the person ticked, and
 * the hand-off of each tick to the orchestrator. A request with another token
 * reads unticked, so a changed request starts over; nothing is ticked before
 * the person ticks it (no stored state is read).
 */
export class AssetConsentTicks {
  private readonly tickedToken = signal<string | null>(null);

  /** True while the person's tick belongs to the request shown now. */
  readonly checked = computed(() => {
    const request = this.request();
    return request !== null && this.tickedToken() === request.token;
  });

  constructor(
    /** The orchestrator snapshot's `assetConsentRequest`. */
    private readonly request: () => AssetConsentRequest | null,
    /** The orchestrator's `setAssetConsents`. */
    private readonly apply: (consents: { token: string }[]) => void,
  ) {}

  /** A tick confirms exactly the shown request; untick withdraws it. */
  change(checked: boolean): void {
    const request = this.request();
    if (!request) return;
    this.tickedToken.set(checked ? request.token : null);
    this.apply(checked ? [{ token: request.token }] : []);
  }
}
