/**
 * The identity line for a rare sat found on a funding coin, rendered the way
 * the family's other sites render it: `<rarity>, sat <sat>, block <block>`.
 *
 * The sat NUMBER is the identity. Rarity and block alone do not name a sat:
 * two sats mined in the same block share both. The block is shown ungrouped to
 * match the explorer the row sits beside.
 *
 * Used by the funding notice's asset list, which names the exact sat. A coin
 * card shows rarity and block only and carries the sat number in its link. A
 * pure, framework-agnostic function; a candidate to move into `ordpool-sdk`
 * alongside the other funding-row helpers.
 */
export function rareSatLabel(rare: { sat: string; block: number; rarity: string }): string {
  const rarity = rare.rarity.charAt(0).toUpperCase() + rare.rarity.slice(1);
  return `${rarity} sat from block\u00a0${rare.block}`;
}
