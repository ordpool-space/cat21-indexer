import { parseSatAmountInput } from 'ordpool-sdk';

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
