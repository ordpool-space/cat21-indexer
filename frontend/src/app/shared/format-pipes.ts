import { Pipe, PipeTransform } from '@angular/core';
import { formatSats, roundFeeRate } from 'ordpool-sdk';

/** A count as the family writes it: "63 786", grouped with no-break spaces (the SDK's grouping). */
@Pipe({ name: 'count' })
export class Count implements PipeTransform {
  transform(value: number): string {
    return formatSats(value);
  }
}

/** A fee rate with its unit: at most two decimals (the SDK's `roundFeeRate`), "0.14 sat/vB". */
@Pipe({ name: 'feeRate' })
export class FeeRate implements PipeTransform {
  transform(rate: number): string {
    return `${roundFeeRate(rate)}\u00a0sat/vB`;
  }
}
