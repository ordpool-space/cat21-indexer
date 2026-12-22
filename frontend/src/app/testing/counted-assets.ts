import { InscriptionId, SentenceCount, namedAssetLines, normalizeInscriptionId } from 'ordpool-sdk';

import { cat21CoinLink } from '../shared/coin-links';
import { renderedLine, textOf } from './rendered-line';

/** `n` different inscription ids; `from` keeps two sets apart. More than ten of them are counted, not named. */
export const inscriptionIds = (n: number, from = 1): InscriptionId[] =>
  Array.from({ length: n }, (_, i) => normalizeInscriptionId(`${(i + from).toString(16).padStart(64, '0')}i0`));

/** Opens every counted list inside `root`, as a click on its count does, and returns each as rendered. */
export function openCounts(root: Element | null, detectChanges: () => void) {
  const lists = [...(root?.querySelectorAll('[data-testid="sentence-count"]') ?? [])];
  for (const details of lists.map((l) => l.querySelector('details') as HTMLDetailsElement)) {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  }
  detectChanges();
  return lists.map((l) => ({
    label: textOf(l.querySelector('summary')),
    items: [...l.querySelectorAll('[data-testid="asset-line-item"]')].map(renderedLine),
    incomplete: textOf(l.querySelector('[data-testid="sentence-count-incomplete"]')),
  }));
}

/** What `openCounts` returns when the page shows exactly the SDK's `counts`, linked as on a coin card. */
export const shownCounts = (counts: readonly SentenceCount[]) => counts.map((c) => ({
  label: c.label,
  items: namedAssetLines(c.items, { linkFor: cat21CoinLink(() => null) }),
  incomplete: c.complete ? null : 'This coin carries more rare sats than listed here.',
}));
