/**
 * @test-kind unit
 * Real:   coinCarriesCat
 * Faked:  nothing; the coin's content is oneCatUtxo (testing/orchestrator-ports.fixtures), the SDK's answer shape
 * Proves: a coin carries a cat only by a read of that very coin that names the number; without one the answer is unknown, not no
 */
import { describe, expect, it } from '@jest/globals';
import { type CatUtxoContent, normalizeInscriptionId, parseCatId } from 'ordpool-sdk';

import { oneCatUtxo } from '../testing/orchestrator-ports.fixtures';
import { coinCarriesCat } from './coin-carries-cat';

const COIN = { txid: 'c7'.repeat(32), vout: 1 };
const AT = `${COIN.txid}:${COIN.vout}`;
const read = oneCatUtxo(AT, 50);
const secondCat = (number: number | null): CatUtxoContent =>
  ({ ...read, assets: [...read.assets, { kind: 'cat', catId: parseCatId('b'.repeat(64)), number, satpoint: `${AT}:546`, sat: null }] });
const inscription50: CatUtxoContent =
  { ...read, assets: [{ kind: 'inscription', inscriptionId: normalizeInscriptionId(`${'c'.repeat(64)}i0`), number: 50, satpoint: `${AT}:0`, sat: null }] };

describe('coinCarriesCat', () => {
  it.each<[string, CatUtxoContent | null, number, boolean | null]>([
    ['the cat alone', read, 50, true],
    ['another cat', read, 51, false],
    ['the second of two cats', secondCat(51), 51, true],
    ['none of two cats', secondCat(51), 52, false],
    ['a cat beside one without a number', secondCat(null), 50, true],
    ['maybe the one without a number', secondCat(null), 52, null],
    ['an inscription with the number, no cat', inscription50, 50, false],
    ['nothing at all', { ...read, assets: [] }, 50, false],
    ['no read yet', null, 50, null],
    ['an index that has not seen the coin', { ...read, indexed: false }, 50, null],
    ['a read of another coin', oneCatUtxo(`${COIN.txid}:2`, 50), 50, null],
  ])('%s', (_what, content, number, expected) => {
    expect(coinCarriesCat(content, COIN, number)).toBe(expected);
  });
});
