import { canonicalInscriptionIds, type CatUtxoContent } from 'ordpool-sdk';

/**
 * ord's repeatable `--inscription` for a whole coin: the id of every cat and
 * ord inscription the read lists, once each (`canonicalInscriptionIds`: a
 * lockTime-21 reveal is a cat and an inscription under one id, one name).
 *
 * Null unless every listed item sits on `outpoint`, so a read of the
 * previous coin never names the next one, and null for an empty read (the
 * SDK refuses an empty coin without names).
 */
export function namesForWholeCoin(
  content: CatUtxoContent | null,
  outpoint: { txid: string; vout: number } | null,
): string[] | null {
  if (!content || !outpoint || content.assets.length === 0) return null;
  const prefix = `${outpoint.txid}:${outpoint.vout}:`;
  if (!content.assets.every((a) => a.satpoint?.startsWith(prefix))) return null;
  return canonicalInscriptionIds(content.assets.map((a) => a.id));
}
