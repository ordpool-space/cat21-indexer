import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { environment } from '../../../environments/environment';
import { AddressLink } from '../address-link';
import { ShortenString } from '../shorten-string';
import { OpenSendsService } from './open-sends.service';

/**
 * What this page sent, or may have sent, above every view. A note stays
 * through another view, another account and a disconnect, until the person
 * closes it, so nobody pays again for something that is still on its way.
 */
@Component({
  selector: 'app-open-sends',
  templateUrl: './open-sends-notice.html',
  styleUrl: './open-sends-notice.scss',
  imports: [AddressLink, ShortenString],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OpenSendsNotice {
  protected readonly sends = inject(OpenSendsService);
  protected readonly explorer = `${environment.ordpoolExplorer}/tx/`;
}
