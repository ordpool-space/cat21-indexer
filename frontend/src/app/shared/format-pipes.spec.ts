/**
 * @test-kind unit
 * Real:   the count, fee rate and day pipes over the SDK's formatters
 * Proves: a count is grouped with no-break spaces and a fee rate keeps up to
 *         two decimals, so a rate near the 0.1 sat/vB relay floor reads exactly;
 *         a day reads the same from an ISO text, milliseconds and a Date
 */
import { describe, it, expect } from '@jest/globals';

import { Count, Day, FeeRate } from './format-pipes';

describe('count', () => {
  it.each([
    [0, '0'],
    [999, '999'],
    [63786, '63\u00a0786'],
    [1234567, '1\u00a0234\u00a0567'],
  ])('writes %s', (value, text) => {
    expect(new Count().transform(value)).toBe(text);
  });
});

describe('feeRate', () => {
  it.each([
    [0.14, '0.14\u00a0sat/vB'],
    [2.675, '2.68\u00a0sat/vB'],
    [3, '3\u00a0sat/vB'],
    [0.30000000000000004, '0.3\u00a0sat/vB'],
  ])('writes %s', (rate, text) => {
    expect(new FeeRate().transform(rate)).toBe(text);
  });
});

describe('day', () => {
  const at = new Date(2026, 10, 4, 14, 32);
  it.each([['an ISO text', at.toISOString()], ['milliseconds', at.getTime()], ['a Date', at]])('writes %s as year, month, day', (_from, value) => {
    expect(new Day().transform(value)).toBe('2026-11-04');
  });
});
