import { firstValueFrom } from 'rxjs';
import {
  Cat21Service,
  Cat21SdkConfig,
  CatUtxoContentPort,
  ContentScanPort,
  FundingTopologySetting,
  Network,
  TxnOutput,
  UtxoContentScanner,
} from 'ordpool-sdk';

import { TxStatusPort, txStatusVia } from './tx-status';

/**
 * The framework-agnostic orchestrators (Cat21MintOrchestrator etc.) are plain
 * classes constructed with injected ports. cat21.space wires the SAME ports for
 * mint / transfer / bid, so they live here once:
 *
 *  - `getUtxos`   -> `Cat21Service.getUtxos` (spendable coins at the payment address, electrs)
 *  - `scan`       -> the SDK's `UtxoContentScanner`, the single-source content
 *                    adapter (full ord + cat21-ord classify). It returns the
 *                    RICH `{ verdict, assets }` form, so the funding recommendation
 *                    carries the inscription ids / rune names / cat ids / rare sat
 *                    that a notice or picker names, instead of a bare
 *                    `has-assets`. Fail-closed: for an unknown / still-scanning
 *                    coin `classify` rejects, so the coin is bucketed `failed`
 *                    and never read as "nothing on the coin".
 *  - `catUtxoContent` -> the same scanner's `inspectCatUtxo`: what sits on the
 *                    cat UTXO a transfer or a bid moves. The SDK decides
 *                    from it whether the UTXO may move (everything on the
 *                    cat's sat moves as one; another sat, runes or unknown
 *                    content is refused) and names every asset either way.
 *  - `broadcast`  -> `Cat21Service.postTransaction` (resolves to the txid)
 *  - `txStatus`   -> our node's `GET /tx/<txid>`. The SDK asks it when a coin of
 *                    a signed transaction is already spent: a wallet outside
 *                    the browser may have sent that transaction itself.
 *  - `network`    -> the app's configured Bitcoin network
 *  - `fundingTopology` -> `'derive'` opts a flow into the asset-to-miner
 *                    safeguard: the orchestrator resolves the wallet's address
 *                    topology from its own wallet context, so when only a coin
 *                    with NAMED assets covers, a separate-address wallet gets a
 *                    NOTICE (proceed) and a one-address wallet a WARNING (block);
 *                    a coin with unnamed assets or unknown content blocks on
 *                    every wallet. OMIT it and the orchestrator blocks every
 *                    wallet: the safe
 *                    default, correct for a flow whose template does not yet
 *                    render the notice.
 *
 * The mint orchestrator also needs `history` (`walletHistory`), added on its page.
 * The bid-create orchestrator needs only `{ getUtxos, scan, network }` (it
 * builds a partial PSBT, never broadcasts); passing the full object is fine.
 * The accept-bid orchestrator needs a `broadcast` returning a full
 * `BroadcastOutcome`, so it assembles its own port from `postTransaction`.
 */
export interface Cat21OrchestratorPorts {
  getUtxos(paymentAddress: string): Promise<TxnOutput[]>;
  scan: ContentScanPort;
  catUtxoContent: CatUtxoContentPort;
  broadcast(signedTxHex: string): Promise<string>;
  txStatus: TxStatusPort;
  network: Network;
  fundingTopology?: FundingTopologySetting;
}

export function cat21OrchestratorPorts(
  cat21: Cat21Service,
  config: Cat21SdkConfig,
  network: Network,
  fundingTopology?: FundingTopologySetting,
  scanner?: UtxoContentScanner,
): Cat21OrchestratorPorts {
  return {
    getUtxos: (paymentAddress) => firstValueFrom(cat21.getUtxos(paymentAddress)),
    // The whole scanner IS a ContentScanPort; it only reads the ord URLs from the
    // config. Using it (not a hand-rolled classifyOutpoint flatten) is what keeps
    // the classifier->verdict->asset-detail mapping in the ONE place the SDK owns.
    //
    // Share the caller's scanner instance (the DI singleton the picker + summary
    // read) so the recommendation's force-scan of covering coins of ANY size
    // lands in the `states$` those surfaces render. A private instance here would
    // scan into a second `states$` the UI never sees, and
    // `UtxoContentScanner.autoScan`'s 50 000-sat cap would then leave a larger
    // asset coin showing "not scanned" in the picker while the SDK has already
    // classified it. A caller without a scanner (a test) gets a fresh one.
    ...withScanner(scanner ?? new UtxoContentScanner(config)),
    broadcast: (signedTxHex) => firstValueFrom(cat21.postTransaction(signedTxHex)),
    txStatus: txStatusVia(config),
    network,
    ...(fundingTopology ? { fundingTopology } : {}),
  };
}

/** One scanner instance serves both the funding scan and the cat UTXO read. */
function withScanner(scanner: UtxoContentScanner): Pick<Cat21OrchestratorPorts, 'scan' | 'catUtxoContent'> {
  return { scan: scanner, catUtxoContent: scanner };
}
