/**
 * What cat21.space's `ShortenString` shows for `id` at its default length: the
 * first eight characters, an ellipsis, the last eight (the SDK's
 * `shortenIdentifier`). A spec builds the expected
 * text from the full value it seeded, never from the page.
 */
export function shortId(id: string): string {
  return id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-8)}`;
}
