import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { asks } from '../shared/drizzle/schema/asks';
import { closureWithoutSettle, OrderbookClosure } from '../shared/drizzle/schema/orderbook-closure';
import { beginArchiveRun, askSaleSats, readCatUtxoSpend, sameCats, settleClosure } from '../shared/orderbook-settle';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { AsksService } from './asks.service';

/**
 * Archive stale asks hourly.
 *
 * An ask is "stale" when the cat's current on-chain outpoint no
 * longer matches the one the seller signed against: the cat has
 * moved (sold, transferred, mint spent), or ord has no current
 * location for it (sat sent to OP_RETURN, miner fee, etc.). The
 * seller's intent no longer applies, so the row leaves the open book.
 *
 * Nothing is deleted. The row moves to `asks_archive` with how it
 * ended, read from electrs: `sold` with `settleTxid` and `saleSats`
 * when the spending tx is a sale to this ask's `payTo`, `spent`
 * with `settleTxid` for any other spend. When electrs cannot answer,
 * the row stays open until the next run rather than being archived
 * with a reason nobody read.
 *
 * ## Safe against a seller asking again mid-run
 *
 * A seller can ask again at a new outpoint DURING the archiver's per-row
 * loop:
 *   1. Archiver reads all rows into memory with outpoint X.
 *   2. Cat moves on-chain to outpoint Y.
 *   3. Archiver calls ord and gets Y.
 *   4. Meanwhile the seller re-lists (upsert overwrites the row with Y).
 *   5. Archiver sees "row.catTxid (X) ≠ current (Y)" from its stale
 *      snapshot; closing by cat_number would close the fresh row.
 *
 * So the archiver captures each row's `id` + `signedAt` at snapshot
 * time and closes via `archiveByIdIfUnchanged(id, signedAt, …)`, a
 * WHERE id=? AND signed_at=? clause. A concurrent upsert bumps
 * signedAt, so the WHERE no longer matches and the fresh row stays
 * open.
 *
 * ## Re-entrancy guard
 *
 * If ord slows down and an archiver run overruns the hourly tick, the
 * next cron would start against the same table. Guard rejects
 * overlapping runs with a debug log; the current run's finish resets
 * the flag.
 */
@Injectable()
export class AsksArchiver implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AsksArchiver.name);
  private running = false;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ordClient: OrdClientService,
    private readonly asksService: AsksService,
    private readonly electrsClient: ElectrsClientService,
  ) {}

  /* jscpd:ignore-start -- the boot-timer / teardown / re-entrancy-guard / @Cron
     scaffolding mirrors the bids archiver on purpose. It stays on each concrete
     archiver rather than a shared base class because @nestjs/schedule discovers
     @Cron via metadata on the instance's own prototype; an inherited decorated
     method can silently fail to register, which would stop archiving unnoticed.
     The real archiving logic (runArchiveInner) is entirely distinct per domain. */
  onModuleInit(): void {
    // Fire once at boot so operators see archive activity in the logs
    // before the first cron tick. Small delay lets migrations + the
    // sync loop settle. Handle stored so onModuleDestroy can clear
    // (leaks under jest teardown otherwise).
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
    const failures = await beginArchiveRun(this.asksService, this.electrsClient, this.logger);
    // Every close needs the spend's confirmations; without the tip none can be
    // counted, so this run closes nothing and the next run asks again.
    const tip = await this.electrsClient.getTipHeight();
    if (tip === 'unknown') {
      this.logger.warn('Archive: no tip height from electrs, closing nothing this run');
      failures.throwIfAny(this.logger, 'Asks archive');
      return;
    }
    const allAsks = await this.drizzle.db.select().from(asks);
    if (allAsks.length === 0) {
      this.logger.debug('Archive: nothing to check');
      failures.throwIfAny(this.logger, 'Asks archive');
      return;
    }
    let checked = 0;
    let archived = 0;
    let ordErrors = 0;
    let electrsDeferred = 0;
    let disagreed = 0;
    for (const row of allAsks) {
      checked++;
      let current;
      try {
        current = await this.ordClient.getCatCurrentLocation(row.catNumber);
      } catch (err) {
        // Don't punish an ask for an ord flake — we'll retry it next tick.
        ordErrors++;
        this.logger.warn(
          `Archive: ord lookup failed for cat #${row.catNumber}: ${err instanceof Error ? err.message : err}`,
        );
        continue;
      }
      // The cat still sits on the signed outpoint: the ask stays open.
      if (current && current.txid === row.catTxid && current.vout === row.catVout) continue;

      // The cat left the outpoint (moved, or ord has no current location for
      // it): the sell intent is void. Read how the outpoint was spent before
      // closing, so the archive records a sale with its price.
      await failures.attempt(`ask ${row.id} (cat #${row.catNumber})`, async () => {
        const closure = await this.closureFor(row, tip);
        if (closure === 'defer') {
          electrsDeferred++;
          return;
        }
        if (closure === 'disagree') {
          if (await this.holdsOtherCats(row, tip)) {
            await this.archiveIfUnchanged(row, closureWithoutSettle('cats-drift'), `other cats on ${row.catTxid}:${row.catVout}`);
            archived++;
            return;
          }
          disagreed++;
          this.logger.warn(
            `Archive: ord says cat #${row.catNumber} left ${row.catTxid}:${row.catVout}, electrs says it is unspent; left open`,
          );
          return;
        }
        const where = current ? `${current.txid}:${current.vout}` : 'no current location on ord';
        await this.archiveIfUnchanged(row, closure, `cat left ${row.catTxid}:${row.catVout} (${where})`);
        archived++;
      });
    }
    this.logger.log(
      `Archive: checked=${checked} archived=${archived} ordErrors=${ordErrors} ` +
        `electrsDeferred=${electrsDeferred} disagreed=${disagreed} failed=${failures.count} in ${Date.now() - started}ms`,
    );
    failures.throwIfAny(this.logger, 'Asks archive');
  }

  /**
   * How an ask whose cat left its outpoint ended. `sold` with the price
   * when the spending tx has the shape of a sale to this ask's `payTo`
   * (`askSaleSats`), `spent` with the spending txid for any other spend,
   * `'disagree'` when electrs reports the outpoint unspent, which contradicts
   * ord and proves no spend, and `'defer'`
   * when electrs cannot answer this run or the spend is not yet confirmed
   * deep enough (`ORDERBOOK_CLOSE_CONFIRMATIONS`).
   */
  private async closureFor(row: typeof asks.$inferSelect, tip: number): Promise<OrderbookClosure | 'defer' | 'disagree'> {
    const read = await readCatUtxoSpend(this.electrsClient, row.catTxid, row.catVout, tip);
    if (read === 'defer') return 'defer';
    if (read.kind === 'unspent') return 'disagree';
    return settleClosure(read.spend, askSaleSats(row, read.spend));
  }

  /**
   * Whether cat21-ord names other cats on the ask's unspent coin, at the same
   * height as electrs. That happens when a replaced block gave the cat another
   * number. An empty list, a failed lookup or another height proves nothing.
   */
  private async holdsOtherCats(row: typeof asks.$inferSelect, tip: number): Promise<boolean> {
    if ((await this.ordClient.getBlockHeight()) !== tip) return false;
    const live = await this.ordClient.getCatsAtOutput(row.catTxid, row.catVout);
    return live !== null && live.length > 0 && !sameCats(row.catsOnUtxo, live);
  }

  /**
   * Archive guarded by `id + signedAt` (see class docstring for the race).
   * If the row was asked again since our snapshot, the WHERE doesn't match and
   * nothing is closed: the fresh row stays open.
   */
  private async archiveIfUnchanged(
    row: typeof asks.$inferSelect,
    closure: OrderbookClosure,
    detail: string,
  ): Promise<void> {
    const closed = await this.asksService.archiveByIdIfUnchanged(row.id, row.signedAt, closure);
    if (closed) {
      this.logger.log(`Archive: closed cat #${row.catNumber} as ${closure.reason} — ${detail}`);
    } else {
      this.logger.log(`Archive: cat #${row.catNumber} was asked again since the snapshot, left open`);
    }
  }
}
