import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';

import type { ElectrsClientService, TxIo } from '../sync/electrs-client.service';
import type { Logger } from '@nestjs/common';

import type { OrderbookClosure } from './drizzle/schema/orderbook-closure';
import { ArchiveFailures } from './archive-failures';

/**
 * Does `spend` (the tx that spent a bid's cat UTXO) settle THIS bid?
 *
 * The buyer signs inputs 1..N with SIGHASH_ALL, which commits to every input
 * outpoint and every output (script and amount). A broadcast that settles the
 * bid therefore has exactly the PSBT's inputs in the PSBT's order and exactly
 * its outputs; only scriptSig and witness data are added at finalisation. The
 * match compares those fields, not the txid: a nested-segwit (P2SH) input gets
 * its scriptSig only when it is finalised, so the PSBT's unsigned txid is not
 * the broadcast txid for such a wallet.
 *
 * Returns false for a PSBT that does not parse; the archiver records that row's
 * closure from the spend alone.
 */
export function spendSettlesBid(psbtBase64: string, spend: TxIo): boolean {
  let tx: btc.Transaction;
  try {
    tx = btc.Transaction.fromPSBT(base64.decode(psbtBase64), {
      allowUnknowInput: true,
      allowUnknowOutput: true,
    });
  } catch {
    return false;
  }
  if (tx.inputsLength !== spend.vin.length || tx.outputsLength !== spend.vout.length) return false;
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    if (!inp.txid) return false;
    if (hex.encode(inp.txid) !== spend.vin[i].txid || (inp.index ?? 0) !== spend.vin[i].vout) return false;
  }
  for (let i = 0; i < tx.outputsLength; i++) {
    const out = tx.getOutput(i);
    if (!out.script || out.amount === undefined) return false;
    if (hex.encode(out.script) !== spend.vout[i].scriptpubkey) return false;
    if (out.amount !== BigInt(spend.vout[i].value)) return false;
  }
  return true;
}

/**
 * What the seller of an ask was paid by `spend`, or null when `spend` does
 * not have the shape of a sale of this ask.
 *
 * The shape is ord's `wallet offer create` layout, which our bid builder
 * matches (`offer/create.rs`): input 0 is the cat UTXO, output 0 carries the
 * cat at the cat UTXO's own value, output 1 pays the seller the price plus
 * that value. An ask is sold when that output 1 goes to the ask's
 * `payTo`; the price is output 1 minus the cat value. Any other spend is not
 * read as a sale, because nothing on-chain then says what was paid.
 */
export function askSaleSats(
  ask: { catTxid: string; catVout: number; payTo: string },
  spend: TxIo,
): number | null {
  const catInput = spend.vin[0];
  if (!catInput || catInput.txid !== ask.catTxid || catInput.vout !== ask.catVout) return null;
  const [catOut, sellerOut] = spend.vout;
  if (!catOut || !sellerOut) return null;
  if (catOut.value !== catInput.prevoutValue) return null;
  if (sellerOut.address !== ask.payTo) return null;
  const price = sellerOut.value - catInput.prevoutValue;
  return price > 0 ? price : null;
}

/**
 * Confirmations a spend needs before the orderbook closes a row on it: the
 * block that confirms it plus one more, so a one-block reorg cannot close an
 * order that is still live. Bids and asks go in as soon as they are
 * posted, unconfirmed inputs included; they come out only on a spend that
 * deep.
 *
 * A mempool spend decides nothing: competing settles of the same order race
 * on fee until one confirms, which is how Bitcoin settles a conflict. The
 * order therefore stays open until a spend is two blocks deep. This is the
 * rule, not a delay to tune away. An unconfirmed or once-confirmed spend, or one the index cannot read
 * (a mempool tx it does not know), leaves the row open until a later run.
 */
export const ORDERBOOK_CLOSE_CONFIRMATIONS = 2;

/** Confirmations of `tx` at best block `tip`; 0 while unconfirmed. */
export function confirmationsAt(tx: TxIo, tip: number): number {
  return tx.confirmation ? tip - tx.confirmation.blockHeight + 1 : 0;
}

/** Whether `tx` is confirmed deep enough to close an order on (`ORDERBOOK_CLOSE_CONFIRMATIONS`). */
export function closesOrder(tx: TxIo, tip: number): boolean {
  return confirmationsAt(tx, tip) >= ORDERBOOK_CLOSE_CONFIRMATIONS;
}

/**
 * How the cat UTXO a row pinned has been spent, as far as electrs can say:
 *
 * - `{ kind: 'spent', spend }`: the spending tx, read in full.
 * - `{ kind: 'unspent' }`: electrs still reports the outpoint unspent. An
 *   archiver asks this only when ord says the cat left, so the two indexes
 *   disagree. That proves no spend, and the archiver leaves the row open.
 * - `'defer'`: electrs could not answer (a blip, or a spend whose tx is
 *   not yet readable), or the spend is not yet confirmed deep enough
 *   (`closesOrder` at `tip`). The archiver leaves the row open and asks again
 *   on its next run, so it never archives a reason it did not read and never
 *   closes on a spend a reorg could undo.
 */
export async function readCatUtxoSpend(
  electrs: Pick<ElectrsClientService, 'getSpendingTx' | 'getTxIo'>,
  txid: string,
  vout: number,
  tip: number,
): Promise<{ kind: 'spent'; spend: TxIo } | { kind: 'unspent' } | 'defer'> {
  const outspend = await electrs.getSpendingTx(txid, vout);
  if (outspend === 'unknown') return 'defer';
  if (!outspend.spent) return { kind: 'unspent' };
  const spend = await electrs.getTxIo(outspend.txid);
  if (spend === 'unknown' || spend === 'not-found') return 'defer';
  if (!closesOrder(spend, tip)) return 'defer';
  return { kind: 'spent', spend };
}

/** Whether both lists name the same cats, in any order. Both are free of duplicates. */
export function sameCats(signed: number[], live: number[]): boolean {
  if (signed.length !== live.length) return false;
  const listed = new Set(live);
  return signed.every((n) => listed.has(n));
}

/**
 * The closure of a row whose cat UTXO `spend` spent: `sold` with `saleSats`
 * when the caller matched the spend to the row, `spent` otherwise. Both carry
 * the settle tx and, once it is confirmed, its block.
 */
export function settleClosure(spend: TxIo, saleSats: number | null): OrderbookClosure {
  const settleBlock = spend.confirmation
    ? { height: spend.confirmation.blockHeight, time: spend.confirmation.blockTime }
    : null;
  return saleSats === null
    ? { reason: 'spent', settleTxid: spend.txid, saleSats: null, settleBlock }
    : { reason: 'sold', settleTxid: spend.txid, saleSats, settleBlock };
}

/** An archive whose rows can name a settle tx that has no block yet. */
export interface SettleConfirmationStore {
  /** Distinct settle txids archived without a block, at most `limit`. */
  unconfirmedSettleTxids(limit: number): Promise<string[]>;
  /** Record the confirming block on every archive row naming `txid`. */
  recordSettleBlock(txid: string, block: { height: number; time: number }): Promise<void>;
}

/**
 * Fill in the block of settle txs that were unconfirmed when their row was
 * archived. A tx still unconfirmed, or one electrs cannot read this run, is
 * asked about again on the next run; its block stays null meanwhile. Returns
 * how many txids got a block.
 */
export async function confirmArchivedSettles(
  store: SettleConfirmationStore,
  electrs: Pick<ElectrsClientService, 'getTxIo'>,
  limit = 100,
): Promise<number> {
  let confirmed = 0;
  for (const txid of await store.unconfirmedSettleTxids(limit)) {
    const io = await electrs.getTxIo(txid);
    if (io === 'unknown' || io === 'not-found' || io.confirmation === null) continue;
    await store.recordSettleBlock(txid, { height: io.confirmation.blockHeight, time: io.confirmation.blockTime });
    confirmed++;
  }
  return confirmed;
}

/**
 * Start an archiver run: create the run's failure collector and run the settle
 * confirmation pass through it, so a failing pass is reported at the end of
 * the run instead of stopping the rows from being checked.
 */
export async function beginArchiveRun(
  store: SettleConfirmationStore,
  electrs: Pick<ElectrsClientService, 'getTxIo'>,
  logger: Logger,
): Promise<ArchiveFailures> {
  const failures = new ArchiveFailures();
  await failures.attempt('settle confirmation pass', async () => {
    const confirmed = await confirmArchivedSettles(store, electrs);
    if (confirmed > 0) logger.log(`Archive: recorded the block of ${confirmed} archived settle tx(s)`);
  });
  return failures;
}
