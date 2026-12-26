import { expect } from '@jest/globals';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { outpointKey, TxnOutput } from 'ordpool-sdk';

import { memoryHistory } from './orchestrator-ports.fixtures';
import { TEST_ORDINALS_ADDRESS, TEST_PAYMENT_ADDRESS } from './test-wallet.fixtures';

/** A mint that spends `coin`, as the browser keeps it. */
export function keptMint(coin: TxnOutput) {
  const tx = new btc.Transaction({ lockTime: 21 });
  tx.addOutputAddress(TEST_ORDINALS_ADDRESS, 546n, btc.NETWORK);
  tx.addInput({ txid: hex.decode(coin.txid), index: coin.vout, sequence: 0xfffffffd, finalScriptWitness: [new Uint8Array(71).fill(1), new Uint8Array(33).fill(2)] });
  return { v: 2, kind: 'cat-mint', createdAt: Date.now(), recipients: [TEST_ORDINALS_ADDRESS], payer: TEST_PAYMENT_ADDRESS, tx: { txid: tx.id, hex: tx.hex }, status: 'pending' };
}

/** A browser history that holds one mint, sent before the page was loaded. */
export async function historyWith(mint: ReturnType<typeof keptMint>) {
  const history = memoryHistory();
  await history.storage.save([mint] as never);
  return history;
}

type FundingPage = { detectChanges(): void; componentInstance: { state(): string; fundingUtxos(): readonly TxnOutput[] } };

/** Let the page work until `done()` holds; the caller's assertion says what is missing when it never does. */
async function settle(page: FundingPage, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!done() && Date.now() < deadline) {
    page.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
  }
}

/** The page has read the connected wallet's coins; what a person fills in before that is reset with the wallet. */
export async function walletRead(page: FundingPage): Promise<void> {
  await settle(page, () => page.componentInstance.state() === 'ready');
  expect(page.componentInstance.state()).toBe('ready');
}

/** The coins the page offers in its list, once there are any. */
export async function offeredCoins(page: FundingPage): Promise<string[]> {
  const offered = () => page.componentInstance.fundingUtxos().map(outpointKey);
  await settle(page, () => offered().length > 0);
  return offered();
}
