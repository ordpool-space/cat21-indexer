import { Pipe, PipeTransform } from '@angular/core';
import { formatCount, formatDate, formatFeeRateLabel } from 'ordpool-sdk';

/** A count as the family writes it: "63 786", grouped with no-break spaces. */
@Pipe({ name: 'count' })
export class Count implements PipeTransform {
  transform(value: number): string {
    return formatCount(value);
  }
}

/** A fee rate with its unit: at most two decimals, "0.14 sat/vB". */
@Pipe({ name: 'feeRate' })
export class FeeRate implements PipeTransform {
  transform(rate: number): string {
    return formatFeeRateLabel(rate);
  }
}

/** A day in the visitor's time zone: "2026-11-04". Takes an ISO text, milliseconds or a Date. */
@Pipe({ name: 'day' })
export class Day implements PipeTransform {
  transform(at: string | number | Date): string {
    return formatDate(new Date(at));
  }
}
