import { formatFiatAmount } from 'ordpool-sdk/core';
import { ordpoolPricesFixture } from 'ordpool-sdk/e2e';

import { shortId } from './short-id';

/** The dollar rate the fees stub answers cat21-wallet with, unless a lane sets another (lib/serve-rate). */
const STUB_USD_PER_BTC = ordpoolPricesFixture().body.USD;

/** An amount as cat21-wallet writes it: bitcoin without trailing zeros, then dollars. */
const amount = (sats: number, usdPerBtc: number): string =>
  `${(sats / 1e8).toFixed(8).replace(/\.?0+$/, '')} BTC (${formatFiatAmount(sats, usdPerBtc, { currency: 'USD' })})`;

/** "A", "A and B", "A, B and C", "A, B, C and 2 more". */
function listOf(names: string[]): string {
  if (names.length === 0) throw new Error('listOf: no names');
  const shown = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
  return shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** The assets of a coin as cat21-wallet names them, in its order: inscriptions, each cat, uncommon sats (by the block that begins with them). */
export function walletAssetNames(coin: { catNumbers: number[]; inscriptionIds?: string[]; uncommonSatBlocks?: number[] }): string[] {
  return [
    ...(coin.inscriptionIds ?? []).map((id) => `Inscription ${shortId(id)}`),
    ...coin.catNumbers.map((n) => `Cat #${n}`),
    ...(coin.uncommonSatBlocks ?? []).map((block) => `the uncommon sat from block ${block}`),
  ];
}

/**
 * The sentence beside the box cat21-wallet wants ticked before it signs away a
 * whole coin with assets on it (cat21-wallet `asset-texts.ts`): what is on the
 * coin, its bitcoin, who gets it and, for a sale, what the seller is paid (the
 * price plus the coin's own value). A spec builds it from what it seeded and
 * read from the ords, never from the popup, so a wallet that reads a wrong
 * coin, address or price turns the lane red. `usdPerBtc` is the rate of a lane
 * that sets its own.
 */
export function givesAwayStatement(args: { names: string[]; valueSats: number; to: string; paidSats?: number; usdPerBtc?: number }): string {
  const usdPerBtc = args.usdPerBtc ?? STUB_USD_PER_BTC;
  const sits = args.names.length === 1 ? 'it sits' : 'they sit';
  const paid = args.paidSats === undefined ? '' : ` for ${amount(args.paidSats, usdPerBtc)}`;
  return `I give away ${listOf(args.names)} and the ${amount(args.valueSats, usdPerBtc)} ${sits} on to ${shortId(args.to)}${paid}.`;
}
