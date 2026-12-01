import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { CoinAssetPart } from 'ordpool-sdk';

/**
 * One asset line from the SDK's coinAssetParts: the words in the text face and
 * the shortened identifier, where the line has one, in the monospace face at
 * the size of the words around it (HQ FORM-CONCEPT b2689c3). "Inscription
 * 6fb976ab…442799i0" sets the id apart; "Cat #1385", a rune or a rare sat is a
 * name and stays in the text face. The caller wraps it in the link or label
 * that carries `href` and `title`.
 */
@Component({
  selector: 'app-asset-part',
  template: `<span class="asset-label" data-testid="asset-part-label">{{ part().label }}</span>@if (part().short; as short) {&ngsp;<code class="short-id" data-testid="asset-part-id">{{ short }}</code>}`,
  styles: `
    // Bootstrap sets code to the small size; an identifier takes the size of its line.
    code {
      font-size: inherit;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AssetPart {
  readonly part = input.required<CoinAssetPart>();
}
