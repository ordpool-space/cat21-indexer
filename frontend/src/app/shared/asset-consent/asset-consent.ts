import { ChangeDetectionStrategy, Component, DestroyRef, Signal, computed, inject, input, output, signal, untracked } from '@angular/core';
import { AssetConsentRequest, ConsentStale } from 'ordpool-sdk';

import { SentenceCounts } from '../sentence-counts/sentence-counts';

let nextId = 0;

/**
 * The confirmation for an SDK `AssetConsentRequest`: one checkbox, its label
 * the request's `statements`, word for word and one line each, as the SDK
 * consumer note requires (no shortening, no own text). The page owns whether
 * the box is ticked and hands each change to the orchestrator
 * (`setAssetConsents`); the box is never ticked by default, and a tick ends
 * with its request (`AssetConsentTickList`). The page places it above its
 * button. A statement that counts has its list right under it, and the lists
 * come before the checkbox in reading and tab order: nobody confirms the loss
 * of things they cannot look up. They stand outside the statement's label, so
 * opening one never ticks the box.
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

/** The part of an SDK orchestrator the checkboxes need: every snapshot as it is written, and where the ticks go. */
export interface ConsentSource<S> {
  subscribe(listener: (snapshot: S) => void): () => void;
  setAssetConsents(consents: { token: string }[]): void;
}

/**
 * The page side of the checkboxes for a list of requests (mint: one per asset
 * on the sat the new cat goes onto): which request tokens the person ticked,
 * and the hand-off to the orchestrator. A tick ends with its request, as the
 * confirmation in the SDK does: it reads every snapshot, so a request that was
 * gone in between (another account, an empty form) comes back unticked. Nothing
 * is ticked before the person ticks it (no stored state is read).
 * Constructed where `inject` works; it stops listening with the page.
 */
export class AssetConsentTickList<S> {
  private readonly tickedTokens = signal<ReadonlySet<string>>(new Set());
  private shown: ReadonlySet<string> = new Set();

  constructor(private readonly orch: ConsentSource<S>, requestsOf: (snapshot: S) => readonly AssetConsentRequest[]) {
    inject(DestroyRef).onDestroy(orch.subscribe((snapshot) => {
      this.shown = new Set(requestsOf(snapshot).map((r) => r.token));
      const ticked = untracked(this.tickedTokens);
      const kept = [...ticked].filter((token) => this.shown.has(token));
      if (kept.length < ticked.size) this.tickedTokens.set(new Set(kept));
    }));
  }

  /** True while the person's tick belongs to `request`. */
  isTicked(request: AssetConsentRequest): boolean {
    return this.tickedTokens().has(request.token);
  }

  /** A tick confirms exactly that request; untick withdraws it. The orchestrator gets every shown request still ticked. */
  change(request: AssetConsentRequest, checked: boolean): void {
    if (!this.shown.has(request.token)) return;
    const next = new Set(this.tickedTokens());
    if (checked) next.add(request.token);
    else next.delete(request.token);
    this.tickedTokens.set(next);
    this.orch.setAssetConsents([...next].map((token) => ({ token })));
  }
}

/** The snapshot fields of transfer and accept-bid the cat coin's confirmation reads. */
interface CatCoinConsentFields {
  assetConsentRequest: AssetConsentRequest | null;
  consentStale: ConsentStale | null;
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
export class CatCoinConsent<S extends CatCoinConsentFields> {
  readonly request: Signal<AssetConsentRequest | null>;
  readonly stale: Signal<string | null>;
  /** True while the person's tick belongs to the request shown now. */
  readonly checked: Signal<boolean>;
  private readonly ticks: AssetConsentTickList<S>;

  constructor(snap: Signal<S>, orch: ConsentSource<S>) {
    this.request = computed(() => snap().assetConsentRequest);
    this.stale = computed(() => snap().consentStale?.userMessage ?? null);
    this.ticks = new AssetConsentTickList(orch, (s) => (s.assetConsentRequest ? [s.assetConsentRequest] : []));
    this.checked = computed(() => {
      const request = this.request();
      return request !== null && this.ticks.isTicked(request);
    });
  }

  /**
   * A click refused for changed contents carries the `stale` sentence as its
   * failure too; the page then shows it once, above the box.
   */
  tells(sentence: string | null): boolean {
    return sentence !== null && sentence === this.stale();
  }

  /** A tick confirms exactly the shown request; untick withdraws it. */
  change(checked: boolean): void {
    const request = this.request();
    if (request) this.ticks.change(request, checked);
  }
}
