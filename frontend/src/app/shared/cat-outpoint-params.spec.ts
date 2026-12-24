/**
 * @test-kind unit
 * Real:   parseCatOutpointFromParams
 * Faked:  nothing
 * Proves: a coin in a link is read only when the txid and the output number are whole; anything else is no coin
 */
import { describe, expect, it } from '@jest/globals';

import { parseCatOutpointFromParams } from './cat-outpoint-params';

const TXID = 'c7'.repeat(32);

describe('parseCatOutpointFromParams', () => {
  it('reads a whole coin, the txid in lower case', () => {
    expect(parseCatOutpointFromParams(TXID.toUpperCase(), '12')).toEqual({ txid: TXID, vout: 12 });
  });

  it.each([
    ['no vout', TXID, undefined],
    ['no txid', undefined, '0'],
    ['a short txid', 'c7c7', '0'],
    ['a vout with a letter', TXID, '0x'],
    ['a hex vout', TXID, '0x1'],
    ['a fraction', TXID, '1.5'],
    ['a negative vout', TXID, '-1'],
    ['a vout beyond whole numbers', TXID, '99999999999999999999'],
  ])('%s: no coin', (_what, txid, vout) => {
    expect(parseCatOutpointFromParams(txid, vout)).toBeNull();
  });
});
