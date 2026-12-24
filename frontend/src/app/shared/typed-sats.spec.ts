/**
 * @test-kind unit
 * Real:   the SDK's reading of a typed amount and its display of one, this site's reading of a price
 * Proves: a field for sats is read whole or not at all, never as the digits
 *         before a separator, and an amount copied from the site is accepted
 */
import { describe, it, expect } from '@jest/globals';
import { formatSats, parseSatAmountInput } from 'ordpool-sdk';

import { typedPrice, typedPriceError, typedWholeNumber } from './typed-sats';

const MESSAGE = 'Enter whole sats without a comma or a point, for example 21\u00a0000.';
const MAX = 2_100_000_000_000_000;

describe('parseSatAmountInput', () => {
  it.each([
    ['21000', 21_000], ['21 000', 21_000], ['21\u00a0000', 21_000], [' 21 000 ', 21_000], ['2 1 0 0 0', 21_000],
    ['021', 21], ['0', 0], [String(MAX), MAX],
    ...[0, 546, 21_000, 1_234_567, MAX].map((sats): [string, number] => [formatSats(sats), sats]),
  ])('reads "%s" as %d', (text, sats) => {
    expect(parseSatAmountInput(text)).toEqual({ kind: 'amount', sats });
  });

  it.each(['', ' ', '\u00a0 '])('finds "%s" empty, which is no mistake and not 0', (text) => {
    expect(parseSatAmountInput(text)).toEqual({ kind: 'empty' });
    expect([typedWholeNumber(text), typedPrice(text), typedPriceError(text)]).toEqual([null, null, null]);
  });

  it.each([
    '21,000', '21.000', '1,234.5', '-21000', '+21000', '1e6', '0x10', '21_000', "21'000", '21 000 sats', 'abc', 'Infinity',
    '\u0662\u0661', '\uff12\uff11', '21\u200b000', '\ufeff21000', '\u200e21000', '21\u2009000', '21\u202f000', '21\t000',
    '21\n000', '21000\n', String(MAX + 1), '9'.repeat(400),
  ])('refuses %j', (text) => {
    expect(parseSatAmountInput(text)).toEqual({ kind: 'invalid', message: MESSAGE });
    expect([typedPrice(text), typedPriceError(text)]).toEqual([null, MESSAGE]);
  });

  it('0 is a number, but no price', () => {
    expect([typedWholeNumber('0'), typedPrice('0'), typedPriceError('0')]).toEqual([0, null, 'Enter a price above 0.']);
  });
});
