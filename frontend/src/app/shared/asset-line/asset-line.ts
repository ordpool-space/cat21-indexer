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
    /* A long list scrolls in its own box, so the button below stays near.
       That it goes on must show without scrolling: the scrollbar is always
       drawn (a styled one never hides, as the overlay bars of macOS and phones
       do), and a shadow lies on an edge that cuts entries off, covered by the
       cover gradients once that end is reached. */
    .asset-line-items {
      list-style: none;
      margin: 0.25rem 0 0;
      padding: 0 0 0 1rem;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 0.15rem;
      max-height: 16rem;
      overflow-y: auto;
      --cover: var(--asset-list-ground);
      /* Shadow and scrollbar take the text's colour, so they show on a light and on a dark ground. */
      --shade: color-mix(in srgb, currentColor 35%, transparent);
      background:
        linear-gradient(var(--cover) 30%, transparent) top / 100% 2rem no-repeat local,
        linear-gradient(transparent, var(--cover) 70%) bottom / 100% 2rem no-repeat local,
        linear-gradient(var(--shade), transparent) top / 100% 0.6rem no-repeat scroll,
        linear-gradient(transparent, var(--shade)) bottom / 100% 0.6rem no-repeat scroll;
    }
    .asset-line-items::-webkit-scrollbar { width: 0.6rem; }
    .asset-line-items::-webkit-scrollbar-track { background: color-mix(in srgb, currentColor 15%, transparent); }
    .asset-line-items::-webkit-scrollbar-thumb { background: currentColor; }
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
