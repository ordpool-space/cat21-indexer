import { CoinCardContentLine } from 'ordpool-sdk';

/** Collapses the template's layout whitespace and keeps the SDK's no-break spaces, so a string compares exactly with the SDK's. */
export const textOf = (node: Element | null | undefined): string | null =>
  node ? (node.textContent ?? '').replace(/[ \t\n\r]+/g, ' ').trim() : null;

/**
 * One rendered asset or content line read off the DOM in the shape of the
 * SDK's `CoinCardContentLine`: text, the title and link of its link or label (AssetLine),
 * and `parts` where the line renders an AssetPart (its `kind` read from the
 * label's `data-kind`). `parts.id` is the full
 * value the page puts in the title of a line that shows a short id, and null
 * on a line without one. A line rendered without an AssetPart has no
 * `parts`, so comparing with the SDK's lines pins which lines the page sets
 * apart.
 */
export function renderedLine(li: Element): CoinCardContentLine {
  const target = li.querySelector('a, span');
  const title = target?.getAttribute('title') ?? null;
  const line: CoinCardContentLine = { text: textOf(li) ?? '', title, href: target?.getAttribute('href') ?? null };
  const label = li.querySelector('[data-testid="asset-part-label"]');
  if (label) {
    const short = textOf(li.querySelector('[data-testid="asset-part-id"]'));
    const kind = label.getAttribute('data-kind') as NonNullable<CoinCardContentLine['parts']>['kind'];
    line.parts = { kind, label: textOf(label) ?? '', id: short === null ? null : title, short };
  }
  return line;
}
