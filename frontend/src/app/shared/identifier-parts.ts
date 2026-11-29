/**
 * A line of SDK text split so each shortened identifier (the token holding
 * "…") renders as one unbreakable `.short-id` and the rest as plain text. The
 * text stays the SDK's, character for character; only where the line may wrap
 * changes, so an identifier never breaks after its ellipsis (HQ
 * FORM-CONCEPT.md: every identifier on one line).
 */
export function identifierParts(text: string): { text: string; id: boolean }[] {
  return text
    .split(/(\S*…\S*)/)
    .filter((part) => part !== '')
    .map((part) => ({ text: part, id: part.includes('…') }));
}
