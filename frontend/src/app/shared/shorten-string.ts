import { Pipe, PipeTransform } from '@angular/core';
import { shortenIdentifier } from 'ordpool-sdk';

@Pipe({
  name: 'shortenString'
})
export class ShortenString implements PipeTransform {
  /**
   * The SDK's `shortenIdentifier`, the one short form of the family (the coin
   * cards use it too): `length` characters around a middle ellipsis, half
   * from each end, 8 + 8 by default. A value no longer than `length` stays
   * whole.
   */
  transform(str: string | null | undefined, length = 16): string {
    if (!str) { return ''; }
    return shortenIdentifier(str, length / 2);
  }
}
