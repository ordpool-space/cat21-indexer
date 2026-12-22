import { ChangeDetectionStrategy, Component, Signal, computed, input, output, signal } from '@angular/core';
import { AssetConsentRequest, ConsentStale } from 'ordpool-sdk';

import { SentenceCounts } from '../sentence-counts/sentence-counts';

let nextId = 0;

/**
 * The confirmation for an SDK `AssetConsentRequest`: one checkbox, its label
 * the request's `statements`, word for word and one line each, as the SDK
 * consumer note requires (no shortening, no own text). The page owns whether
 * the box is ticked and hands each change to the orchestrator
 * (`setAssetConsents`); the box is never ticked by default, and a request with
 * a new token starts unticked again because the page keys its state on the
 * token. The page places it above its button. A statement that counts has its
 * list right under it, and the lists come before the checkbox in reading and
 * tab order: nobody confirms the loss of things they cannot look up. They
 * stand outside the statement's label, so opening one never ticks the box.
 */
@Component({
  selector: 'app-asset-consent',
  template: `
    <div class="asset-consent" [attr.data-testid]="testidPrefix() + '-consent'">
      <div class="asset-consent-statements">
        @for (statement of request().statementDetails; track $index) {
          <div>
            <label class="asset-consent-statement" [attr.for]="boxId" [attr.data-testid]="testidPrefix() + '-consent-statement'">{{ statement.text }}</label>
            <app-sentence-counts [counts]="statement.counts" [attr.data-testid]="testidPrefix() + '-consent-counts'" />
          </div>
        }
      </div>
      <input type="checkbox" [id]="boxId" [checked]="checked()" (change)="checkedChange.emit($any($event.target).checked)"
             [attr.data-testid]="testidPrefix() + '-consent-box'" />
    </div>
  `,
  styles: `
    .asset-consent { display: grid; grid-template-columns: auto minmax(0, 1fr); column-gap: 0.5rem; align-items: start; }
    /* The box stands left of the first statement and after the statements and their lists in the document. */
    .asset-consent input { grid-area: 1 / 1; margin-top: 0.3rem; cursor: pointer; }
    .asset-consent-statements { grid-area: 1 / 2; display: grid; gap: 0.5rem; }
    /* A statement names a full inscription id or a full address, one unbroken
       word longer than a phone screen: the column may shrink below it inside
       the row, and the word breaks where it has to. */
    .asset-consent-statements { min-width: 0; }
    .asset-consent-statement { display: block; overflow-wrap: anywhere; cursor: pointer; }
  `,
  imports: [SentenceCounts],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AssetConsent {
  /** Ties every statement's label to the one checkbox. */
  readonly boxId = `asset-consent-box-${nextId++}`;

  /** What the SDK asks the person to confirm. */
  readonly request = input.required<AssetConsentRequest>();

  /** Whether the person ticked the box for this request's token. */
  readonly checked = input.required<boolean>();

  /** Test-id prefix: `<prefix>-consent`, `-consent-box`, `-consent-statement`. */
  readonly testidPrefix = input.required<string>();

  readonly checkedChange = output<boolean>();
}

/**
 * The page side of the checkboxes for a list of requests (mint: one per asset
 * on the sat the new cat goes onto): which request tokens the person ticked,
 * and the hand-off to the orchestrator. Only ticks whose token is among the
 * requests shown now count, so a changed request starts over; nothing is
 * ticked before the person ticks it (no stored state is read).
 */
export class AssetConsentTickList {
  private readonly tickedTokens = signal<ReadonlySet<string>>(new Set());

  constructor(
    /** The requests shown now. */
    private readonly requests: () => readonly AssetConsentRequest[],
    /** The orchestrator's `setAssetConsents`. */
    private readonly apply: (consents: { token: string }[]) => void,
  ) {}

  /** True while the person's tick belongs to `request`. */
  isTicked(request: AssetConsentRequest): boolean {
    return this.tickedTokens().has(request.token);
  }

  /** A tick confirms exactly that request; untick withdraws it. The orchestrator gets every shown request still ticked. */
  change(request: AssetConsentRequest, checked: boolean): void {
    const shown = new Set(this.requests().map((r) => r.token));
    if (!shown.has(request.token)) return;
    const next = new Set([...this.tickedTokens()].filter((t) => shown.has(t)));
    if (checked) next.add(request.token);
    else next.delete(request.token);
    this.tickedTokens.set(next);
    this.apply([...next].map((token) => ({ token })));
  }
}

/**
 * The page side of one checkbox (transfer, accept: one request at a time),
 * the single-request form of `AssetConsentTickList`.
 */
export class AssetConsentTicks {
  private readonly list: AssetConsentTickList;

  /** True while the person's tick belongs to the request shown now. */
  readonly checked = computed(() => {
    const request = this.request();
    return request !== null && this.list.isTicked(request);
  });

  constructor(
    /** The orchestrator snapshot's `assetConsentRequest`. */
    private readonly request: () => AssetConsentRequest | null,
    /** The orchestrator's `setAssetConsents`. */
    apply: (consents: { token: string }[]) => void,
  ) {
    this.list = new AssetConsentTickList(() => {
      const r = this.request();
      return r ? [r] : [];
    }, apply);
  }

  /** A tick confirms exactly the shown request; untick withdraws it. */
  change(checked: boolean): void {
    const request = this.request();
    if (request) this.list.change(request, checked);
  }
}

/**
 * The cat coin's confirmation on transfer and accept-bid, read off the
 * orchestrator snapshot: `request`, the SDK's request to confirm by name what
 * leaves with the action (`AssetConsentRequest`), or null, shown as its
 * statements beside one checkbox above the button; `stale`, the SDK's
 * sentence when a confirmation was given for a request that has changed since
 * (`consentStale`), shown neutral above the checkbox, never a page-side text
 * or a guessed cause; `checked` and `change`, the box, each tick handed to
 * the orchestrator.
 */
export class CatCoinConsent {
  readonly request: Signal<AssetConsentRequest | null>;
  readonly stale: Signal<string | null>;
  private readonly ticks: AssetConsentTicks;

  constructor(
    snap: Signal<{ assetConsentRequest: AssetConsentRequest | null; consentStale: ConsentStale | null }>,
    /** The orchestrator's `setAssetConsents`. */
    apply: (consents: { token: string }[]) => void,
  ) {
    this.request = computed(() => snap().assetConsentRequest);
    this.stale = computed(() => snap().consentStale?.userMessage ?? null);
    this.ticks = new AssetConsentTicks(this.request, apply);
  }

  /** True while the person's tick belongs to the request shown now. */
  get checked(): Signal<boolean> {
    return this.ticks.checked;
  }

  /** A tick confirms exactly the shown request; untick withdraws it. */
  change(checked: boolean): void {
    this.ticks.change(checked);
  }
}
