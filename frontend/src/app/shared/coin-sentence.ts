import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { CoinSentenceParts } from 'ordpool-sdk';

import { OutpointLink } from './short-id-link';

/** An SDK sentence that names one coin, with the coin as a link that carries its full outpoint. */
@Component({
  selector: 'app-coin-sentence',
  template: `{{ parts().before }}<app-outpoint-link [txid]="parts().outpoint.txid" [vout]="parts().outpoint.vout" />{{ parts().after }}`,
  imports: [OutpointLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CoinSentence {
  readonly parts = input.required<CoinSentenceParts>();
}
