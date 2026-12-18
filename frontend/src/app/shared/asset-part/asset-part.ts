import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { CoinAssetLineParts } from 'ordpool-sdk';

/**
 * One asset line from its SDK `parts` (a `CoinCardContentLine` that names an
 * asset): the words in the text face and the shortened identifier, where the
 * line has one, in the monospace face at the size of the words around it (HQ
 * FORM-CONCEPT b2689c3). "Inscription 6fb976ab…442799i0" sets the id apart;
 * "Cat #1385", a rune or a rare sat is a name and stays in the text face. The
 * label carries the SDK's `kind` as `data-kind`, so a page test reads which
 * asset a line names without parsing its words. The caller wraps it in the link
 * or label that carries the line's `href` and `title`.
 */
@Component({
  selector: 'app-asset-part',
  template: `<span class="asset-label" data-testid="asset-part-label" [attr.data-kind]="part().kind">{{ part().label }}</span>@if (part().short; as short) {&ngsp;<code class="short-id" data-testid="asset-part-id">{{ short }}</code>}`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AssetPart {
  readonly part = input.required<CoinAssetLineParts>();
}
