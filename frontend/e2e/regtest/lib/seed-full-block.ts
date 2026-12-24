import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { mineBlocks, regtestWallet, rpc, waitForOrdSync } from 'ordpool-sdk/e2e';

/**
 * One block with `count` mints. cat21-ord lists 100 cats of a block per page
 * (`PAGE_SIZE` in its `server.rs`), so a second page needs more than that. The
 * mints go into the block directly (`generateblock`): each spends its own
 * output of one fan-out transaction, which keeps them free of the mempool's
 * limit on chained transactions.
 */
export async function seedFullBlock(count: number): Promise<{ height: number }> {
  const key = btc.utils.randomPrivateKeyBytes();
  const pay = btc.p2tr(btc.utils.pubSchnorr(key));
  const script = hex.encode(pay.script);
  const { address } = JSON.parse(rpc('decodescript', script)) as { address: string };
  const block = (txs: string[]) => rpc('generateblock', address, JSON.stringify(txs));

  const COIN = 2_000n;
  const FEE = 1_000n;
  const total = BigInt(count) * COIN + 10_000n;
  const fundingTxid = rpc(`-rpcwallet=${regtestWallet()}`, 'sendtoaddress', address, (Number(total) / 1e8).toFixed(8)).trim();
  mineBlocks(1);
  const funding = JSON.parse(rpc('getrawtransaction', fundingTxid, '1')) as { vout: { scriptPubKey: { hex: string } }[] };

  const spend = (txid: string, index: number, amount: bigint, outputs: bigint[], lockTime: number) => {
    const tx = new btc.Transaction({ lockTime });
    tx.addInput({ txid, index, sequence: 0xfffffffe, tapInternalKey: pay.tapInternalKey, witnessUtxo: { script: pay.script, amount } });
    for (const sats of outputs) tx.addOutput({ script: pay.script, amount: sats });
    tx.signIdx(key, 0);
    tx.finalize();
    return tx;
  };
  const fanOut = spend(fundingTxid, funding.vout.findIndex((o) => o.scriptPubKey.hex === script), total, Array<bigint>(count).fill(COIN), 0);
  block([fanOut.hex]);
  block(Array.from({ length: count }, (_, i) => spend(fanOut.id, i, COIN, [COIN - FEE], 21).hex));

  const height = Number(rpc('getblockcount').trim());
  await waitForOrdSync(height);
  return { height };
}
