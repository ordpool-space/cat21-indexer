import { ChangeDetectionStrategy, Component, input, signal } from '@angular/core';
import { CoinCardContentLine } from 'ordpool-sdk';

import { AssetPart } from '../asset-part/asset-part';

/**
 * One SDK asset line (`CoinCardContentLine`) as every list here shows it: its
 * text, linked where the SDK says, the full value in the title, an identifier
 * in the monospace face (AssetPart). A `collapsed` line only counts ("12
 * inscriptions"): it is a disclosure whose label is that count, and opening it
 * lists every asset it stands for (`items`), each a line of its own. Nobody
 * has to decide about things they cannot look up. The entries render once it
 * is open, since a count can stand for a thousand.
 */
@Component({
  selector: 'app-asset-line',
  template: `
    @if (line().items; as items) {
      <details [attr.data-testid]="testid()" (toggle)="open.set($any($event.target).open)">
        <summary data-testid="asset-line-count">{{ line().text }}</summary>
        @if (open()) {
          <ul class="asset-line-items" data-testid="asset-line-items">
            @for (item of items; track $index) {
              <li data-testid="asset-line-item"><app-asset-line [line]="item" /></li>
            }
          </ul>
        }
      </details>
    } @else if (line().href; as href) {
      <a [href]="href" target="_blank" rel="noopener" [attr.title]="line().title" [attr.data-testid]="testid()">@if (line().parts; as parts) {<app-asset-part [part]="parts" />} @else {{{ line().text }}}</a>
    } @else {
      <span [attr.title]="line().title" [attr.data-testid]="testid()">@if (line().parts; as parts) {<app-asset-part [part]="parts" />} @else {{{ line().text }}}</span>
    }
  `,
  styles: `
    a { color: inherit; text-decoration: underline; }
    summary { cursor: pointer; }
    /* A long list scrolls in its own box, so the button below stays near. */
    .asset-line-items {
      list-style: none;
      margin: 0.25rem 0 0;
      padding: 0 0 0 1rem;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 0.15rem;
      max-height: 16rem;
      overflow-y: auto;
    }
    .asset-line-items > li { overflow-wrap: anywhere; }
  `,
  imports: [AssetPart],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AssetLine {
  readonly line = input.required<CoinCardContentLine>();

  /** Test id of the link, the label or the disclosure; none when null. */
  readonly testid = input<string | null>(null);

  readonly open = signal(false);
}
