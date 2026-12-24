import { type CatUtxoContent } from 'ordpool-sdk';

/**
 * Whether the cat with this number sits on the coin at `outpoint`, by the SDK's
 * read of that coin. Null while nothing says so either way: no read yet, a read
 * of another coin, an index that has not seen the coin, a cat without a number.
 */
export function coinCarriesCat(
  content: CatUtxoContent | null,
  outpoint: { txid: string; vout: number },
  catNumber: number,
): boolean | null {
  if (!content?.indexed) return null;
  const prefix = `${outpoint.txid}:${outpoint.vout}:`;
  if (!content.assets.every((a) => a.satpoint?.startsWith(prefix))) return null;
  const numbers = content.assets.flatMap((a) => (a.kind === 'cat' ? [a.number] : []));
  if (numbers.includes(catNumber)) return true;
  return numbers.includes(null) ? null : false;
}

/** The first cat a page showed on the coin at `outpoint` that `now`, a later read, does not have there, or one it did not show; null when the cats are the same. */
export function changedCat(
  shown: CatUtxoContent,
  now: CatUtxoContent,
  outpoint: { txid: string; vout: number },
): { catNumber: number | null } | null {
  const at = `${outpoint.txid}:${outpoint.vout}:`;
  const cats = (content: CatUtxoContent) => content.assets.filter((a) => a.kind === 'cat');
  const gone = cats(shown).find((a) => !cats(now).some((b) => b.catId === a.catId && b.satpoint?.startsWith(at)));
  if (gone) return { catNumber: gone.number };
  return cats(now).length === cats(shown).length ? null : { catNumber: null };
}
