import { normalizeInscriptionId, parseCatId, type CatUtxoAsset, type CatUtxoContent } from 'ordpool-sdk';

import { namesForWholeCoin } from './coin-names';

const TXID = 'aa'.repeat(32);
const COIN = { txid: TXID, vout: 1 };
// A cat's id is its mint txid; an inscription's id is ord's `<txid>i<n>`.
const CAT_A = parseCatId('a'.repeat(64));
const CAT_B = parseCatId('b'.repeat(64));
const INSC_A = normalizeInscriptionId(`${'a'.repeat(64)}i0`);
const INSC_C = normalizeInscriptionId(`${'c'.repeat(64)}i0`);

const cat = (catId: typeof CAT_A, at: string): CatUtxoAsset => ({ kind: 'cat', catId, number: 1, satpoint: `${at}0`, sat: 1 });
const insc = (inscriptionId: typeof INSC_A, at: string): CatUtxoAsset => ({ kind: 'inscription', inscriptionId, number: 1, satpoint: `${at}0`, sat: 1 });

function content(assets: CatUtxoAsset[]): CatUtxoContent {
  return { indexed: true, spent: false, assets, runeNames: [], runeBalances: null, rareSats: [], moreRareSats: false };
}

describe('namesForWholeCoin', () => {
  it('names cats by cat id and inscriptions by inscription id, each once and sorted: a lockTime-21 reveal is in both lists', () => {
    const at = `${TXID}:1:`;
    expect(namesForWholeCoin(content([cat(CAT_B, at), cat(CAT_A, at), insc(INSC_C, at), insc(INSC_A, at), cat(CAT_B, at)]), COIN))
      .toEqual({ catIds: [CAT_A, CAT_B], inscriptionIds: [INSC_A, INSC_C] });
  });

  it('a coin with only cats names no inscription', () => {
    expect(namesForWholeCoin(content([cat(CAT_A, `${TXID}:1:`)]), COIN)).toEqual({ catIds: [CAT_A], inscriptionIds: [] });
  });

  it('is null for a read of another coin, so the previous read never names the next coin', () => {
    expect(namesForWholeCoin(content([cat(CAT_A, `${TXID}:0:`)]), COIN)).toBeNull();
    expect(namesForWholeCoin(content([cat(CAT_A, `${TXID}:10:`)]), COIN)).toBeNull();
  });

  it('is null without a read, without a coin, and for an empty read', () => {
    expect(namesForWholeCoin(null, COIN)).toBeNull();
    expect(namesForWholeCoin(content([cat(CAT_A, `${TXID}:1:`)]), null)).toBeNull();
    expect(namesForWholeCoin(content([]), COIN)).toBeNull();
  });
});
