/**
 * What `ShortenString` shows for `id` at its default length: the first eight
 * characters, an ellipsis, the last eight (the SDK's `shortenIdentifier`). Built from the full value, so a spec
 * pins the shortening rule rather than echoing the pipe's own output.
 */
export function shortId(id: string): string {
  return id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-8)}`;
}

/** A shortened identifier as the page renders it: the short text, the full value in `title`. */
export function expectShortId(el: Element | null, full: string | undefined): void {
  if (full === undefined) throw new Error('expectShortId: no full value to compare against');
  expect(el?.textContent?.trim()).toBe(shortId(full));
  expect(el?.getAttribute('title')).toBe(full);
}

/**
 * A notice's inscription line as the SDK writes it (coinAssetLines): "Inscription",
 * an ordinary space (a narrow card may break before the id), the shortened id;
 * the full id in the line's title.
 */
export function expectInscriptionLine(el: Element | null, full: string | undefined): void {
  if (full === undefined) throw new Error('expectInscriptionLine: no full value to compare against');
  expect(el?.textContent?.trim()).toBe(`Inscription ${shortId(full)}`);
  expect(el?.getAttribute('title')).toBe(full);
}
