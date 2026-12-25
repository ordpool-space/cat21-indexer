import { createHash } from 'node:crypto';

import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { verifyBidCanConfirm, type BidUnconfirmableReason } from 'ordpool-sdk/cat21-validation';

import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { bids } from '../shared/drizzle/schema/bids';
import { closureWithoutSettle, OrderbookClosure } from '../shared/drizzle/schema/orderbook-closure';
import { beginArchiveRun, closesOrder, readCatUtxoSpend, sameCats, settleClosure, spendSettlesBid } from '../shared/orderbook-settle';
import { ArchiveFailures } from '../shared/archive-failures';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { readBidPrevouts } from './bid-prevouts';
import { BidsService } from './bids.service';

/**
 * Parents of unconfirmed funding one bid may look up per run. A bid with more
 * is read on from where it stopped on the next run, so no bid can use up a run
 * and each is checked in full within a few.
 */
export const PARENT_LOOKUPS_PER_RUN = 25;

/**
 * What the chain's values prove about a bid, for good. The other reasons of
 * `verifyBidCanConfirm` say that the check itself got no result; closing a bid
 * cannot be undone, so those leave it open.
 */
const CLOSING_REASONS: ReadonlySet<BidUnconfirmableReason> = new Set<BidUnconfirmableReason>(['duplicate-input', 'inputs-below-outputs', 'fee-below-minimum']);

/** What one run has read from electrs so far; bids share funding txs and parents. */
interface RunReads {
  tip: number;
  outspends: Map<string, Awaited<ReturnType<ElectrsClientService['getSpendingTx']>>>;
  /** By spending txid: whether it is confirmed deep enough to close on, null when unreadable. */
  deepSpends: Map<string, boolean | null>;
  /** By bid id: the parent the next run starts at. */
  nextParent: Map<string, number>;
}

/**
 * Archive stale bids hourly. Four independent staleness vectors, all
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
 *   3. **Replaced funding.** A buyer funding tx that was unconfirmed at
 *      bid time (`unconfirmedFunding`) can never confirm once another tx
 *      spending one of its inputs has confirmed (RBF, or the coins spent
 *      elsewhere). The PSBT then names an outpoint that will never exist.
 *      The index no longer knows the replaced tx, so the check reads the
 *      parent outpoints recorded at POST.
 *
 *   4. **Sums that do not add up.** The bid spends a coin twice or, by the
 *      values the chain has for its coins, pays out more than it spends or
 *      leaves less than the least fee nodes relay (`verifyBidCanConfirm`). Neither the values of
 *      an outpoint nor a stored PSBT ever change, so a bid that passed is not
 *      asked again. While one of its coins
 *      cannot be read, or the check gets no result, it stays open.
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
 * outpoint). Outspends and spending txs are read once per run, however
 * many bids name them. Each bid costs at most `MAX_BUYER_INPUTS`
 * outspends plus `PARENT_LOOKUPS_PER_RUN` parents, so a run grows with
 * the number of bids and not with the size of any one of them.
 *
 * Race-safety: `archiveIfUnchanged` closes by id AND the PSBT the
 * archiver read. A buyer re-bidding between snapshot and close keeps
 * the id but replaces the PSBT via `onDuplicateKeyUpdate`, so the
 * WHERE no longer matches and the fresh bid stays open.
 *
 * Re-entrancy guard + boot-timer teardown mirror the asks
 * archiver pattern.
 */
@Injectable()
export class BidsArchiver implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BidsArchiver.name);
  private running = false;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  /** By bid id: the parent a bid's next look starts at; bids that left the book drop out each run. */
  private nextParent = new Map<string, number>();
  /** By bid id: the hash of the PSBT whose sums were found to add up; bids that left the book drop out each run. */
  private addsUp = new Map<string, string>();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ordClient: OrdClientService,
    private readonly electrsClient: ElectrsClientService,
    private readonly bidsService: BidsService,
  ) {}

  /* jscpd:ignore-start -- the boot-timer / teardown / re-entrancy-guard / @Cron
     scaffolding mirrors the asks archiver on purpose. It stays on each concrete
     archiver rather than a shared base class because @nestjs/schedule discovers
     @Cron via metadata on the instance's own prototype; an inherited decorated
     method can silently fail to register, which would stop archiving unnoticed.
     The real archiving logic (runArchiveInner) is entirely distinct per domain. */
  onModuleInit(): void {
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      this.runArchive().catch((err) => {
        this.logger.error('Initial archive run failed', err instanceof Error ? err.stack : err);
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
  async runArchive(): Promise<void> {
    if (this.running) {
      this.logger.debug('Archive: previous run still active, skipping this tick');
      return;
    }
    this.running = true;
    try {
      await this.runArchiveInner();
    } finally {
      this.running = false;
    }
  }
  /* jscpd:ignore-end */

  private async runArchiveInner(): Promise<void> {
    const started = Date.now();
    // One failing row must not stop the rows after it; the run still fails
    // visibly at the end (see ArchiveFailures).
    const failures = await beginArchiveRun(this.bidsService, this.electrsClient, this.logger);
    // Every close needs the spend's confirmations; without the tip none can be
    // counted, so this run closes nothing and the next run asks again.
    const tip = await this.electrsClient.getTipHeight();
    if (tip === 'unknown') {
      this.logger.warn('Archive: no tip height from electrs, closing nothing this run');
      failures.throwIfAny(this.logger, 'Bids archive');
      return;
    }
    const allBids = await this.drizzle.db.select().from(bids);
    if (allBids.length === 0) {
      this.logger.debug('Archive: nothing to check');
      failures.throwIfAny(this.logger, 'Bids archive');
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

    const openIds = new Set(allBids.map((b) => b.id));
    // A bid this run does not get to (its cat could not be read) keeps its place.
    const nextParent = new Map([...this.nextParent].filter(([id]) => openIds.has(id)));
    for (const id of this.addsUp.keys()) if (!openIds.has(id)) this.addsUp.delete(id);
    const reads: RunReads = { tip, outspends: new Map(), deepSpends: new Map(), nextParent };
    let checked = 0;
    let archivedSellerSide = 0;
    let archivedBuyerSide = 0;
    let ordErrors = 0;
    let electrsDeferred = 0;
    let disagreed = 0;
    for (const [outpoint, group] of grouped) {
      const [txid, voutStr] = outpoint.split(':');
      const vout = Number(voutStr);
      let live: number[] | null;
      try {
        live = await this.ordClient.getCatsAtOutput(txid, vout);
      } catch (err) {
        ordErrors++;
        this.logger.warn(
          `Archive: ord /output lookup failed for ${outpoint}: ${err instanceof Error ? err.message : err}`,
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
        if (read.kind === 'unspent') {
          disagreed += group.length;
          this.logger.warn(`Archive: ord lists no cat on ${outpoint}, electrs says it is unspent; bids left open`);
          continue;
        }
        for (const row of group) {
          checked++;
          const closure = settleClosure(read.spend, spendSettlesBid(row.psbtBase64, read.spend) ? row.bidSats : null);
          await this.archiveRow(failures, row, closure, `seller-side: signed=[${row.catsOnUtxo.join(',')}], live=[]`);
          archivedSellerSide++;
        }
        continue;
      }

      for (const row of group) {
        checked++;
        if (!sameCats(row.catsOnUtxo, live)) {
          // Only at electrs' height does ord's list say anything about now.
          if ((await this.ordClient.getBlockHeight()) !== tip) {
            disagreed++;
            this.logger.warn(`Archive: ord lists other cats on ${outpoint} but is not at electrs' height ${tip}; bid ${row.id} left open`);
            continue;
          }
          await this.archiveRow(
            failures,
            row,
            closureWithoutSettle('cats-drift'),
            `seller-side: signed=[${row.catsOnUtxo.join(',')}], live=[${live.join(',')}]`,
          );
          archivedSellerSide++;
          continue;
        }
        // Buyer-side liveness check — per-input electrs outspend.
        // Extract the buyer input outpoints from the stored PSBT.
        // If ANY input is spent, the PSBT is unbroadcastable.
        let buyerInputsAllLive: boolean | null;
        try {
          buyerInputsAllLive = await this.checkBuyerInputsLive(row.psbtBase64, reads);
        } catch (err) {
          this.logger.warn(
            `Archive: failed to parse PSBT for bid ${row.id}: ${err instanceof Error ? err.message : err}`,
          );
          // A PSBT that can't parse anymore is corrupt — close it.
          await this.archiveRow(failures, row, closureWithoutSettle('invalid-psbt'), 'PSBT parse failed');
          archivedBuyerSide++;
          continue;
        }
        if (buyerInputsAllLive === false) {
          await this.archiveRow(
            failures,
            row,
            closureWithoutSettle('funding-spent'),
            'at least one buyer funding UTXO spent',
          );
          archivedBuyerSide++;
          continue;
        }
        const replaced = await this.replacedFundingTxid(row, reads);
        if (replaced !== null) {
          await this.archiveRow(
            failures,
            row,
            closureWithoutSettle('funding-replaced'),
            `funding tx ${replaced} can never confirm: a confirmed tx spent one of its inputs`,
          );
          archivedBuyerSide++;
          continue;
        }
        const unconfirmable = await this.whyUnconfirmable(row);
        if (unconfirmable !== null) {
          await this.archiveRow(failures, row, closureWithoutSettle('invalid-psbt'), unconfirmable);
          archivedBuyerSide++;
        }
      }
    }
    this.nextParent = reads.nextParent;
    this.logger.log(
      `Archive: checked=${checked} archivedSellerSide=${archivedSellerSide} ` +
        `archivedBuyerSide=${archivedBuyerSide} ordErrors=${ordErrors} ` +
        `electrsDeferred=${electrsDeferred} disagreed=${disagreed} failed=${failures.count} in ${Date.now() - started}ms`,
    );
    failures.throwIfAny(this.logger, 'Bids archive');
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
  private async checkBuyerInputsLive(psbtBase64: string, reads: RunReads): Promise<boolean | null> {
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
      const outspend = await this.readOutspend(txid, vout, reads);
      if (outspend === 'unknown' || !outspend.spent) continue;
      if (await this.isDeepSpend(outspend.txid, reads)) return false;
    }
    return true;
  }

  /** `getSpendingTx`, asked once per run and outpoint. */
  private async readOutspend(txid: string, vout: number, reads: RunReads) {
    const key = `${txid}:${vout}`;
    const known = reads.outspends.get(key);
    if (known !== undefined) return known;
    const outspend = await this.electrsClient.getSpendingTx(txid, vout);
    reads.outspends.set(key, outspend);
    return outspend;
  }

  /** Whether the spending tx is confirmed deep enough to close a bid on, read once per run; null when unreadable. */
  private async isDeepSpend(txid: string, reads: RunReads): Promise<boolean | null> {
    const known = reads.deepSpends.get(txid);
    if (known !== undefined) return known;
    const spend = await this.electrsClient.getTxIo(txid);
    const deep = spend === 'unknown' || spend === 'not-found' ? null : closesOrder(spend, reads.tip);
    reads.deepSpends.set(txid, deep);
    return deep;
  }

  /**
   * The funding tx of a bid (recorded unconfirmed at bid time) that can never
   * confirm any more, or null. A funding tx is dead when one of the outpoints
   * it spends was spent by ANOTHER tx that has `ORDERBOOK_CLOSE_CONFIRMATIONS`
   * confirmations: an RBF replacement, or the buyer spending those coins
   * elsewhere. An unspent parent, an unreadable outspend and a shallower spend
   * all leave the bid open.
   *
   * One parent spent by the funding tx itself settles the question for that
   * tx: it stands in the chain or the mempool, so nothing else spent its other
   * parents, and they are not read. That holds for this run only: an
   * unconfirmed funding tx can still be replaced, so every run asks again.
   */
  private async replacedFundingTxid(row: typeof bids.$inferSelect, reads: RunReads): Promise<string | null> {
    const parents = (row.unconfirmedFunding ?? []).flatMap((f) => f.parents.map((p) => ({ ...p, funding: f.txid })));
    if (parents.length === 0) return null;
    const start = (this.nextParent.get(row.id) ?? 0) % parents.length;
    const standing = new Set<string>();
    let lookups = 0;
    let step = 0;
    for (; step < parents.length && lookups < PARENT_LOOKUPS_PER_RUN; step++) {
      const parent = parents[(start + step) % parents.length];
      if (standing.has(parent.funding)) continue;
      lookups++;
      const outspend = await this.readOutspend(parent.txid, parent.vout, reads);
      if (outspend === 'unknown' || !outspend.spent) continue;
      if (outspend.txid === parent.funding) {
        standing.add(parent.funding);
        continue;
      }
      if (await this.isDeepSpend(outspend.txid, reads)) return parent.funding;
    }
    reads.nextParent.set(row.id, (start + step) % parents.length);
    return null;
  }

  /** Why no block can include this bid once accepted, by the chain's values of its coins; null when one can, while a coin cannot be read, or when the check got no result. */
  private async whyUnconfirmable(row: typeof bids.$inferSelect): Promise<string | null> {
    const psbtHash = createHash('sha256').update(row.psbtBase64).digest('hex');
    if (this.addsUp.get(row.id) === psbtHash) return null;
    const bytes = base64.decode(row.psbtBase64);
    const tx = btc.Transaction.fromPSBT(bytes, { allowUnknowInput: true, allowUnknowOutput: true });
    const read = await readBidPrevouts(this.electrsClient.readingEachTxOnce(), tx);
    if ('missing' in read) {
      this.logger.warn(`Archive: value of ${read.outpoint} is ${read.missing}, sums of bid ${row.id} not checked this run`);
      return null;
    }
    const checked = verifyBidCanConfirm(bytes, read.prevouts);
    if (!checked.ok) {
      const why = `${checked.reason}: ${checked.detail}`;
      if (CLOSING_REASONS.has(checked.reason)) return why;
      this.logger.warn(`Archive: sums of bid ${row.id} not checked, bid left open (${why})`);
      return null;
    }
    this.addsUp.set(row.id, psbtHash);
    return null;
  }

  /** Close one bid; a throw is recorded in `failures` and the bid stays open. */
  private async archiveRow(
    failures: ArchiveFailures,
    row: typeof bids.$inferSelect,
    closure: OrderbookClosure,
    detail: string,
  ): Promise<void> {
    await failures.attempt(`bid ${row.id} on ${row.catTxid}:${row.catVout}`, async () => {
      const closed = await this.bidsService.archiveIfUnchanged(row.id, row.psbtBase64, closure);
      const who = `bid on ${row.catTxid}:${row.catVout} from buyer ${row.buyerOrdinalsAddress}`;
      if (closed) {
        this.logger.log(`Archive: closed ${who} as ${closure.reason} — ${detail}`);
      } else {
        this.logger.log(`Archive: ${who} was re-posted since the snapshot, left open`);
      }
    });
  }
}
