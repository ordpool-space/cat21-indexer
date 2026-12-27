/** A coin as `UtxoContentScanner.autoScan` takes it. */
export interface CoinToScan {
  txid: string;
  vout: number;
  value: number;
}

const coinsKey = (coins: readonly CoinToScan[]): string =>
  coins.map((c) => `${c.txid}:${c.vout}:${c.value}`).sort().join();

/**
 * Whether two lists hold the same coins, in any order: the `equal` of the
 * signals that feed `autoScan`. The orchestrators hand out new lists with every
 * scan answer, and `autoScan` belongs to a change of the coins or the fee: its
 * own answers would call it again, and while an index is silent each call takes
 * up the coins it has not asked about, in the places a picked coin's check
 * waits for.
 */
export function sameCoinsToScan(a: readonly CoinToScan[], b: readonly CoinToScan[]): boolean {
  return a === b || coinsKey(a) === coinsKey(b);
}
