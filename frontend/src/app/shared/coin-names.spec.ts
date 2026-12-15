import type { CatUtxoContent } from 'ordpool-sdk';

import { namesForWholeCoin } from './coin-names';

const TXID = 'aa'.repeat(32);
const COIN = { txid: TXID, vout: 1 };
const A = `${'a'.repeat(64)}i0`;
const B = `${'b'.repeat(64)}i0`;

function content(satpointPrefix: string, ids: string[]): CatUtxoContent {
  return {
    indexed: true,
    assets: ids.map((id, i) => ({ kind: i === 0 ? 'cat' : 'inscription', id, number: i, satpoint: `${satpointPrefix}0`, sat: 1 })),
    runeNames: [],
    runeBalances: null,
  };
}

describe('namesForWholeCoin', () => {
  it('names each id once in ord order: a reveal listed as cat and inscription is one name', () => {
    expect(namesForWholeCoin(content(`${TXID}:1:`, [B, A, B]), COIN)).toEqual([A, B]);
  });

  it('is null for a read of another coin, so the previous read never names the next coin', () => {
    expect(namesForWholeCoin(content(`${TXID}:0:`, [A]), COIN)).toBeNull();
    expect(namesForWholeCoin(content(`${TXID}:10:`, [A]), COIN)).toBeNull();
  });

  it('is null without a read, without a coin, and for an empty read', () => {
    expect(namesForWholeCoin(null, COIN)).toBeNull();
    expect(namesForWholeCoin(content(`${TXID}:1:`, [A]), null)).toBeNull();
    expect(namesForWholeCoin(content(`${TXID}:1:`, []), COIN)).toBeNull();
  });
});
