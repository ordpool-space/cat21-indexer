/**
 * What `ShortenString` shows for `id` at its default length: the first six
 * characters, an ellipsis, the last six. Built from the full value, so a spec
 * pins the shortening rule rather than echoing the pipe's own output.
 */
export function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 6)}…${id.slice(-6)}`;
}

/** A shortened identifier as the page renders it: the short text, the full value in `title`. */
export function expectShortId(el: Element | null, full: string | undefined): void {
  if (full === undefined) throw new Error('expectShortId: no full value to compare against');
  expect(el?.textContent?.trim()).toBe(shortId(full));
  expect(el?.getAttribute('title')).toBe(full);
}
