import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { listings } from '../shared/drizzle/schema/listings';
import { closureWithoutSettle, OrderbookClosure } from '../shared/drizzle/schema/orderbook-closure';
import { beginArchiveRun, listingSaleSats, readCatUtxoSpend, settleClosure } from '../shared/orderbook-settle';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { ListingsService } from './listings.service';

/**
 * Archive stale listings hourly.
 *
 * A listing is "stale" when the cat's current on-chain outpoint no
 * longer matches the one the seller signed against: the cat has
 * moved (sold, transferred, mint spent), or ord has no current
 * location for it (sat sent to OP_RETURN, miner fee, etc.). The
 * seller's intent no longer applies, so the row leaves the open book.
 *
 * Nothing is deleted. The row moves to `listings_archive` with how it
 * ended, read from electrs: `sold` with `settleTxid` and `saleSats`
 * when the spending tx is a sale to this listing's `payTo`, `spent`
 * with `settleTxid` for any other spend. When electrs cannot answer,
 * the row stays open until the next run rather than being archived
 * with a reason nobody read.
 *
 * ## Safe against a seller re-listing mid-run
 *
 * A seller can re-list at a new outpoint DURING the archiver's per-row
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
export class ListingsArchiver implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ListingsArchiver.name);
  private running = false;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ordClient: OrdClientService,
    private readonly listingsService: ListingsService,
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
    const failures = await beginArchiveRun(this.listingsService, this.electrsClient, this.logger);
    // Every close needs the spend's confirmations; without the tip none can be
    // counted, so this run closes nothing and the next run asks again.
    const tip = await this.electrsClient.getTipHeight();
    if (tip === 'unknown') {
      this.logger.warn('Archive: no tip height from electrs, closing nothing this run');
      failures.throwIfAny(this.logger, 'Listings archive');
      return;
    }
    const allListings = await this.drizzle.db.select().from(listings);
    if (allListings.length === 0) {
      this.logger.debug('Archive: nothing to check');
      failures.throwIfAny(this.logger, 'Listings archive');
      return;
    }
    let checked = 0;
    let archived = 0;
    let ordErrors = 0;
    let electrsDeferred = 0;
    for (const row of allListings) {
      checked++;
      let current;
      try {
        current = await this.ordClient.getCatCurrentLocation(row.catNumber);
      } catch (err) {
        // Don't punish a listing for an ord flake — we'll retry it next tick.
        ordErrors++;
        this.logger.warn(
          `Archive: ord lookup failed for cat #${row.catNumber}: ${err instanceof Error ? err.message : err}`,
        );
        continue;
      }
      // The cat still sits on the signed outpoint: the listing stays open.
      if (current && current.txid === row.catTxid && current.vout === row.catVout) continue;

      // The cat left the outpoint (moved, or ord has no current location for
      // it): the sell intent is void. Read how the outpoint was spent before
      // closing, so the archive records a sale with its price.
      await failures.attempt(`listing ${row.id} (cat #${row.catNumber})`, async () => {
        const closure = await this.closureFor(row, tip);
        if (closure === 'defer') {
          electrsDeferred++;
          return;
        }
        const where = current ? `${current.txid}:${current.vout}` : 'no current location on ord';
        await this.archiveIfUnchanged(row, closure, `cat left ${row.catTxid}:${row.catVout} (${where})`);
        archived++;
      });
    }
    this.logger.log(
      `Archive: checked=${checked} archived=${archived} ordErrors=${ordErrors} ` +
        `electrsDeferred=${electrsDeferred} failed=${failures.count} in ${Date.now() - started}ms`,
    );
    failures.throwIfAny(this.logger, 'Listings archive');
  }

  /**
   * How a listing whose cat left its outpoint ended. `sold` with the price
   * when the spending tx has the shape of a sale to this listing's `payTo`
   * (`listingSaleSats`), `spent` with the spending txid for any other spend,
   * `unknown` when electrs still reports the outpoint unspent, and `'defer'`
   * when electrs cannot answer this run or the spend is not yet confirmed
   * deep enough (`ORDERBOOK_CLOSE_CONFIRMATIONS`).
   */
  private async closureFor(row: typeof listings.$inferSelect, tip: number): Promise<OrderbookClosure | 'defer'> {
    const read = await readCatUtxoSpend(this.electrsClient, row.catTxid, row.catVout, tip);
    if (read === 'defer') return 'defer';
    if (read.kind === 'unspent') return closureWithoutSettle('unknown');
    return settleClosure(read.spend, listingSaleSats(row, read.spend));
  }

  /**
   * Archive guarded by `id + signedAt` (see class docstring for the race).
   * If the row was re-listed since our snapshot, the WHERE doesn't match and
   * nothing is closed: the fresh row stays open.
   */
  private async archiveIfUnchanged(
    row: typeof listings.$inferSelect,
    closure: OrderbookClosure,
    detail: string,
  ): Promise<void> {
    const closed = await this.listingsService.archiveByIdIfUnchanged(row.id, row.signedAt, closure);
    if (closed) {
      this.logger.log(`Archive: closed cat #${row.catNumber} as ${closure.reason} — ${detail}`);
    } else {
      this.logger.log(`Archive: cat #${row.catNumber} was re-listed since the snapshot, left open`);
    }
  }
}
