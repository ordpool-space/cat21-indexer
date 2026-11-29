import { CoinLinkFor, defaultCoinLink } from 'ordpool-sdk';

/**
 * Where an asset line on a coin card or in the notice links, for the SDK's
 * `linkFor`. A cat and a sat open their page on this site, relative, so the
 * link stays on the network the page runs on (regtest, a preview, cat21.space).
 * An inscription and a rune keep the SDK's links to ordpool.space; a rune
 * links once its etching has resolved.
 */
export function cat21CoinLink(runeEtchingTxid: (runeName: string) => string | null): CoinLinkFor {
  return (kind, ref) => {
    switch (kind) {
      case 'cat':
        return `/cat/${ref}`;
      case 'sat':
        return `/sat/${ref}`;
      default:
        return defaultCoinLink(kind, ref, runeEtchingTxid);
    }
  };
}
