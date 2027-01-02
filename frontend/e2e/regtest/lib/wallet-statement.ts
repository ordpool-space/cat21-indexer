import { formatSatsWithFiat } from 'ordpool-sdk/core';
import { ordpoolPricesFixture } from 'ordpool-sdk/e2e';

import { shortId } from './short-id';

/** The dollar rate the fees stub answers cat21-wallet with, unless a lane sets another (lib/serve-rate). */
const STUB_USD_PER_BTC = ordpoolPricesFixture().body.USD;

/** One entry of the sentence: a cat, the count that stands for many cats, or anything else on the coin. */
export interface WalletAssetName {
  name: string;
  kind: 'cat' | 'many-cats' | 'other';
}

/** cat21-wallet names at most this many things before it says "2 more"; cats take these places first. */
const MAX_NAMED = 3;
/** From one cat more than this on, cat21-wallet says only how many there are: "11 cats". */
const MAX_CATS_ONE_BY_ONE = 10;

/**
 * "A", "A and B", "A, B and C", "A, B, C and 2 more". A cat never stands behind
 * "2 more": where the sentence counts, every cat comes first by its number, and
 * the other names fill what is left of the three places. "11 cats" always come first.
 */
function listOf(assets: WalletAssetName[]): string {
  if (assets.length === 0) throw new Error('listOf: no names');
  const cats = assets.filter(({ kind }) => kind !== 'other');
  const others = assets.filter(({ kind }) => kind === 'other');
  const places = Math.max(0, MAX_NAMED - cats.length);
  const behindCount = others.length - places;
  const isCatsFirst = behindCount > 0 || assets.some(({ kind }) => kind === 'many-cats');
  const inOrder = isCatsFirst ? [...cats, ...others.slice(0, places)] : assets;
  const shown = [...inOrder.map(({ name }) => name), ...(behindCount > 0 ? [`${behindCount} more`] : [])];
  return shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** The assets of a coin as cat21-wallet names them, in its order: inscriptions, each cat, uncommon sats (by the block that begins with them). */
export function walletAssetNames(coin: { catNumbers: number[]; inscriptionIds?: string[]; uncommonSatBlocks?: number[] }): WalletAssetName[] {
  const cats: WalletAssetName[] = coin.catNumbers.length > MAX_CATS_ONE_BY_ONE
    ? [{ name: `${coin.catNumbers.length} cats`, kind: 'many-cats' }]
    : coin.catNumbers.map((n) => ({ name: `Cat #${n}`, kind: 'cat' }));
  return [
    ...(coin.inscriptionIds ?? []).map((id): WalletAssetName => ({ name: `Inscription ${shortId(id)}`, kind: 'other' })),
    ...cats,
    ...(coin.uncommonSatBlocks ?? []).map((block): WalletAssetName => ({ name: `the uncommon sat from block ${block}`, kind: 'other' })),
  ];
}

/**
 * The sentence beside the box cat21-wallet wants ticked before it signs away a
 * whole coin with assets on it (cat21-wallet `asset-texts.ts`): what is on the
 * coin, its amount, who gets it and, for a sale, what the seller is paid (the
 * price plus the coin's own value). A spec builds it from what it seeded and
 * read from the ords, never from the popup, so a wallet that reads a wrong
 * coin, address or price turns the lane red. `usdPerBtc` is the rate of a lane
 * that sets its own.
 */
export function givesAwayStatement(args: { names: WalletAssetName[]; valueSats: number; to: string; paidSats?: number; usdPerBtc?: number }): string {
  const usdPerBtc = args.usdPerBtc ?? STUB_USD_PER_BTC;
  const amount = (sats: number): string => formatSatsWithFiat(sats, usdPerBtc, { currency: 'USD' });
  const sits = args.names.length === 1 && args.names[0].kind !== 'many-cats' ? 'it sits' : 'they sit';
  const paid = args.paidSats === undefined ? '' : ` for ${amount(args.paidSats)}`;
  return `I give away ${listOf(args.names)} and the ${amount(args.valueSats)} ${sits} on to ${shortId(args.to)}${paid}.`;
}
