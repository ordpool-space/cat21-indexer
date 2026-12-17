import { canonicalCatIds, canonicalInscriptionIds, type CatUtxoContent, type NamedCoinContent } from 'ordpool-sdk';

/**
 * ord's repeatable `--inscription` for a whole coin, as the SDK's two lists:
 * every cat by its cat id and every ord inscription by its inscription id the
 * read lists, once each (`canonicalCatIds`, `canonicalInscriptionIds`).
 *
 * Null unless every listed item sits on `outpoint`, so a read of the
 * previous coin never names the next one, and null for an empty read (the
 * SDK refuses an empty coin without names).
 */
export function namesForWholeCoin(
  content: CatUtxoContent | null,
  outpoint: { txid: string; vout: number } | null,
): NamedCoinContent | null {
  if (!content || !outpoint || content.assets.length === 0) return null;
  const prefix = `${outpoint.txid}:${outpoint.vout}:`;
  if (!content.assets.every((a) => a.satpoint?.startsWith(prefix))) return null;
  return {
    catIds: canonicalCatIds(content.assets.flatMap((a) => (a.kind === 'cat' ? [a.catId] : []))),
    inscriptionIds: canonicalInscriptionIds(content.assets.flatMap((a) => (a.kind === 'inscription' ? [a.inscriptionId] : []))),
  };
}
