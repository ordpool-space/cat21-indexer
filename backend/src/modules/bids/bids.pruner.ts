import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';

import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { bids } from '../shared/drizzle/schema/bids';
import { closureWithoutSettle, OrderbookClosure } from '../shared/drizzle/schema/orderbook-closure';
import { beginPruneRun, closesOrder, readCatUtxoSpend, settleClosure, spendSettlesBid } from '../shared/orderbook-settle';
import { PruneFailures } from '../shared/prune-failures';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { BidsService } from './bids.service';

/**
 * Prune stale bids hourly. Two independent staleness vectors, both
 * of which make the bid unbroadcastable at accept-time:
 *
 *   1. **Seller-side drift.** The cat UTXO the buyer signed against
 *      (PSBT input 0) no longer holds the same cats bundle — cat
 *      already sold, transferred, or consolidated with something new.
 *      Detected via ord `/output/<outpoint>`.
 *
 *   2. **Buyer-side drift.** The buyer's funding UTXOs (PSBT inputs
 *      1..N) have been spent elsewhere — the buyer's wallet moved
 *      the funds via some other tx after posting the bid, so the
 *      PSBT's inputs are void. Detected via electrs `/tx/{txid}/
 *      outspend/{vout}` per input, then the spending tx's block.
 *
 * Either one → the PSBT would be rejected by the mempool if the
 * seller tried to accept it. Keeping such bids open fills the
 * orderbook with dead entries; sellers waste time clicking Accept
 * on bids that always fail. A bid leaves the open book only once the
 * spend that ends it has `ORDERBOOK_CLOSE_CONFIRMATIONS` confirmations:
 * a spend in the mempool or one block deep can still be undone, and a
 * funding tx the index does not know may yet be mined.
 *
 * Nothing is deleted. The bid moves to `bids_archive` with how it
 * ended. When the cat UTXO was spent, electrs names the spending tx:
 * `sold` (with `settleTxid` and `saleSats` = the bid) when that tx
 * has exactly this PSBT's inputs and outputs (`spendSettlesBid`),
 * `spent` (with `settleTxid`) otherwise. When electrs cannot answer,
 * the bids on that outpoint stay open until the next run rather than
 * being archived with a reason nobody read.
 *
 * Batching: bids on the same UTXO share one ord lookup (grouped by
 * outpoint). Per-bid electrs outspend checks are per-input (~1-3
 * calls per bid). Cost: ~O(bids) electrs calls per prune tick,
 * which is fine on our own electrs.
 *
 * Race-safety: `archiveIfUnchanged` closes by id AND the PSBT the
 * pruner read. A buyer re-bidding between snapshot and close keeps
 * the id but replaces the PSBT via `onDuplicateKeyUpdate`, so the
 * WHERE no longer matches and the fresh bid stays open.
 *
 * Re-entrancy guard + boot-timer teardown mirror the listings
 * pruner pattern.
 */
@Injectable()
export class BidsPruner implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BidsPruner.name);
  private running = false;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ordClient: OrdClientService,
    private readonly electrsClient: ElectrsClientService,
    private readonly bidsService: BidsService,
  ) {}

  /* jscpd:ignore-start -- the boot-timer / teardown / re-entrancy-guard / @Cron
     scaffolding mirrors the listings pruner on purpose. It stays on each concrete
     pruner rather than a shared base class because @nestjs/schedule discovers
     @Cron via metadata on the instance's own prototype; an inherited decorated
     method can silently fail to register, which would stop pruning unnoticed.
     The real pruning logic (runPruneInner) is entirely distinct per domain. */
  onModuleInit(): void {
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      this.runPrune().catch((err) => {
        this.logger.error('Initial prune failed', err instanceof Error ? err.stack : err);
      });
    }, 60_000);
  }

  onModuleDestroy(): void {
    if (this.bootTimer !== null) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async runPrune(): Promise<void> {
    if (this.running) {
      this.logger.debug('Prune: previous run still active, skipping this tick');
      return;
    }
    this.running = true;
    try {
      await this.runPruneInner();
    } finally {
      this.running = false;
    }
  }
  /* jscpd:ignore-end */

  private async runPruneInner(): Promise<void> {
    const started = Date.now();
    // One failing row must not stop the rows after it; the run still fails
    // visibly at the end (see PruneFailures).
    const failures = await beginPruneRun(this.bidsService, this.electrsClient, this.logger);
    // Every close needs the spend's confirmations; without the tip none can be
    // counted, so this run closes nothing and the next run asks again.
    const tip = await this.electrsClient.getTipHeight();
    if (tip === 'unknown') {
      this.logger.warn('Prune: no tip height from electrs, closing nothing this run');
      failures.throwIfAny(this.logger, 'Bids prune');
      return;
    }
    const allBids = await this.drizzle.db.select().from(bids);
    if (allBids.length === 0) {
      this.logger.debug('Prune: nothing to check');
      failures.throwIfAny(this.logger, 'Bids prune');
      return;
    }

    // Group by outpoint so all bids on the same UTXO share one ord
    // /output lookup. Buyer-side per-input electrs checks are still
    // per-bid (different buyers have different funding UTXOs).
    const grouped = new Map<string, typeof allBids>();
    for (const row of allBids) {
      const key = `${row.catTxid}:${row.catVout}`;
      const arr = grouped.get(key) ?? [];
      arr.push(row);
      grouped.set(key, arr);
    }

    let checked = 0;
    let droppedSellerSide = 0;
    let droppedBuyerSide = 0;
    let ordErrors = 0;
    let electrsDeferred = 0;
    for (const [outpoint, group] of grouped) {
      const [txid, voutStr] = outpoint.split(':');
      const vout = Number(voutStr);
      let live: number[] | null;
      try {
        live = await this.ordClient.getCatsAtOutput(txid, vout);
      } catch (err) {
        ordErrors++;
        this.logger.warn(
          `Prune: ord /output lookup failed for ${outpoint}: ${err instanceof Error ? err.message : err}`,
        );
        continue;
      }

      // Seller-side: the UTXO carries no cats any more (spent, or never
      // held any). Read how it was spent once for the whole group, so a
      // sale archives as `sold` and every competing bid as `spent`.
      if (live === null || live.length === 0) {
        const read = await readCatUtxoSpend(this.electrsClient, txid, vout, tip);
        if (read === 'defer') {
          electrsDeferred += group.length;
          continue;
        }
        for (const row of group) {
          checked++;
          const closure =
            read.kind === 'unspent'
              ? closureWithoutSettle('cats-drift')
              : settleClosure(read.spend, spendSettlesBid(row.psbtBase64, read.spend) ? row.bidSats : null);
          await this.archiveRow(failures, row, closure, `seller-side: signed=[${row.catsOnUtxo.join(',')}], live=[]`);
          droppedSellerSide++;
        }
        continue;
      }

      for (const row of group) {
        checked++;
        if (!bidCatsMatchLive(row.catsOnUtxo, live)) {
          await this.archiveRow(
            failures,
            row,
            closureWithoutSettle('cats-drift'),
            `seller-side: signed=[${row.catsOnUtxo.join(',')}], live=[${live.join(',')}]`,
          );
          droppedSellerSide++;
          continue;
        }
        // Buyer-side liveness check — per-input electrs outspend.
        // Extract the buyer input outpoints from the stored PSBT.
        // If ANY input is spent, the PSBT is unbroadcastable.
        let buyerInputsAllLive: boolean | null;
        try {
          buyerInputsAllLive = await this.checkBuyerInputsLive(row.psbtBase64, tip);
        } catch (err) {
          this.logger.warn(
            `Prune: failed to parse PSBT for bid ${row.id}: ${err instanceof Error ? err.message : err}`,
          );
          // A PSBT that can't parse anymore is corrupt — close it.
          await this.archiveRow(failures, row, closureWithoutSettle('invalid-psbt'), 'PSBT parse failed');
          droppedBuyerSide++;
          continue;
        }
        if (buyerInputsAllLive === false) {
          await this.archiveRow(
            failures,
            row,
            closureWithoutSettle('funding-spent'),
            'at least one buyer funding UTXO spent',
          );
          droppedBuyerSide++;
        }
      }
    }
    this.logger.log(
      `Prune: checked=${checked} droppedSellerSide=${droppedSellerSide} ` +
        `droppedBuyerSide=${droppedBuyerSide} ordErrors=${ordErrors} ` +
        `electrsDeferred=${electrsDeferred} failed=${failures.count} in ${Date.now() - started}ms`,
    );
    failures.throwIfAny(this.logger, 'Bids prune');
  }

  /**
   * Parse the stored PSBT, extract inputs 1..N (input 0 is the seller's
   * cat UTXO — that's the seller-side check's job), and ask electrs how each
   * was spent. Returns:
   *   true  → no buyer input is spent by a tx confirmed deep enough
   *   false → at least one buyer input is spent by a tx with
   *           `ORDERBOOK_CLOSE_CONFIRMATIONS` or more confirmations
   *
   * Only a confirmed spend closes the bid. A spend still in the mempool or
   * confirmed once, a funding tx the index does not know (a mempool tx it
   * missed, or one dropped and never mined), and an electrs blip all keep
   * the bid open; it is checked again on the next run.
   */
  private async checkBuyerInputsLive(psbtBase64: string, tip: number): Promise<boolean | null> {
    const bytes = base64.decode(psbtBase64);
    const tx = btc.Transaction.fromPSBT(bytes, {
      allowUnknowInput: true,
      allowUnknowOutput: true,
    });
    if (tx.inputsLength < 2) return null;
    for (let i = 1; i < tx.inputsLength; i++) {
      const inp = tx.getInput(i);
      if (!inp.txid) continue;
      const txid = hex.encode(inp.txid);
      const vout = inp.index ?? 0;
      const outspend = await this.electrsClient.getSpendingTx(txid, vout);
      if (outspend === 'unknown' || !outspend.spent) continue;
      const spend = await this.electrsClient.getTxIo(outspend.txid);
      if (spend === 'unknown' || spend === 'not-found') continue;
      if (closesOrder(spend, tip)) return false;
    }
    return true;
  }

  /** Close one bid; a throw is recorded in `failures` and the bid stays open. */
  private async archiveRow(
    failures: PruneFailures,
    row: typeof bids.$inferSelect,
    closure: OrderbookClosure,
    detail: string,
  ): Promise<void> {
    await failures.attempt(`bid ${row.id} on ${row.catTxid}:${row.catVout}`, async () => {
      const closed = await this.bidsService.archiveIfUnchanged(row.id, row.psbtBase64, closure);
      const who = `bid on ${row.catTxid}:${row.catVout} from buyer ${row.buyerOrdinalsAddress}`;
      if (closed) {
        this.logger.log(`Prune: closed ${who} as ${closure.reason} — ${detail}`);
      } else {
        this.logger.log(`Prune: ${who} was re-posted since the snapshot, left open`);
      }
    });
  }
}

/**
 * Set-equality on cats arrays. Both sides are ascending-deduped per
 * insert-time canonicalization, but sort on read too to guard
 * against a JSON-storage round-trip that preserves insertion order
 * from an older schema.
 */
function bidCatsMatchLive(signed: number[], live: number[]): boolean {
  if (signed.length !== live.length) return false;
  const sa = [...signed].sort((a, b) => a - b);
  const sb = [...live].sort((a, b) => a - b);
  return sa.every((v, i) => v === sb[i]);
}
