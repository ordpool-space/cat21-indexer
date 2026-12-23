/** What a field for sats holds. */
export type SatAmountInput =
  | { kind: 'empty' }
  | { kind: 'amount'; sats: number }
  | { kind: 'invalid'; message: string };

/** 21 million BTC. */
const MAX_SATS = 2_100_000_000_000_000;

const NOT_WHOLE_SATS = 'Enter whole sats without a comma or a point, for example 21\u00a0000.';

/**
 * The text of a field for sats: digits, with the plain and no-break spaces the
 * site itself groups amounts with. A comma or a point is refused: "21,000" is
 * twenty-one thousand to one person and twenty-one to another. `trim()` and
 * `\s` stay out, because they also drop line breaks and invisible characters.
 * Whether the amount is high enough is for the action to say.
 */
export function parseSatAmountInput(text: string): SatAmountInput {
  const digits = text.replace(/[ \u00a0]/g, '');
  if (digits === '') return { kind: 'empty' };
  const sats = /^[0-9]+$/.test(digits) ? Number(digits) : Infinity;
  return sats <= MAX_SATS ? { kind: 'amount', sats } : { kind: 'invalid', message: NOT_WHOLE_SATS };
}

/** The number a field holds, 0 included, or null while it holds none. */
export function typedWholeNumber(text: string): number | null {
  const read = parseSatAmountInput(text);
  return read.kind === 'amount' ? read.sats : null;
}

/** The price a field holds, or null while it holds none. A price is above 0. */
export function typedPrice(text: string): number | null {
  return typedWholeNumber(text) || null;
}

/** The message under a price field whose text is no price; an empty field has none. */
export function typedPriceError(text: string): string | null {
  const read = parseSatAmountInput(text);
  if (read.kind === 'invalid') return read.message;
  return read.kind === 'amount' && read.sats === 0 ? 'Enter a price above 0.' : null;
}
