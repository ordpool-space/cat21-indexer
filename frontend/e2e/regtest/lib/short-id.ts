/**
 * What cat21.space's `ShortenString` shows for `id` at its default length: the
 * first six characters, an ellipsis, the last six. A spec builds the expected
 * text from the full value it seeded, never from the page.
 */
export function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 6)}…${id.slice(-6)}`;
}
