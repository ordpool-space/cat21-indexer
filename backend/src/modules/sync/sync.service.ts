import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { and, asc, eq, gt, gte, inArray, isNull, max, sum } from 'drizzle-orm';
import { Cat21ParserService, getCatColorCategory, RarityToken, scoreAndRank } from 'ordpool-parser';
import { CacheService } from '../shared/cache/cache.service';
import { CATEGORIES, deriveCategory } from '../shared/categories';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { cats } from '../shared/drizzle/schema/cats';
import { ElectrsClientService } from './electrs-client.service';
import { OrdCatDetail, OrdClientService } from './ord-client.service';
import { findReplacedCats, readBlockHash, SyncErrorCode, SyncStop } from './replaced-blocks';
import { readSyncIntervalMsFromEnv } from './sync-interval';

const BATCH_SIZE = 50;

/** Rows per mint-value backfill page, and electrs lookups in flight at once. */
const MINT_VALUE_BACKFILL_PAGE = 200;
const MINT_VALUE_BACKFILL_CONCURRENCY = 8;

/** A cat as ord reports it, plus the value of its mint transaction's first output. */
interface SyncedCat {
  detail: OrdCatDetail;
  mintValue: number;
}

/** The mint txid of a cat: ord ids it as `<mint txid>i0`. */
function mintTxidOf(detail: OrdCatDetail): string {
  return detail.id.replace(/i\d+$/, '');
}

@Injectable()
export class SyncService implements OnModuleInit {
  private readonly logger = new Logger(SyncService.name);
  private syncing = false;
  private localMax = -1;

  private lastSuccessAt: Date | null = null;
  private lastErrorAt: Date | null = null;
  private lastError: SyncErrorCode | null = null;

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ordClient: OrdClientService,
    private readonly electrsClient: ElectrsClientService,
    private readonly cache: CacheService,
  ) {}

  getSyncHealth(): { lastSuccessAt: Date | null; lastErrorAt: Date | null; lastError: SyncErrorCode | null } {
    return {
      lastSuccessAt: this.lastSuccessAt,
      lastErrorAt: this.lastErrorAt,
      lastError: this.lastError,
    };
  }

  /**
   * Boot-time backfill chain: fill `dominant_color_category` on any
   * rows where it's NULL (minted before the column existed), then
   * recompute per-category rarity ranks.
   *
   * Fire-and-forget on purpose: a cold backfill on a large table can
   * take minutes, and we don't want it to block app readiness or hold
   * up the HTTP listener. The column is nullable and search queries
   * against it just don't match the un-backfilled rows until they're
   * filled in.
   *
   * Genesis cats are included: `getCatColorCategory` returns 'black'
   * or 'white' for them (the parser's two hardcoded genesis palettes),
   * so they get a valid bucket and stop being NULL once backfill runs.
   */
  async onModuleInit(): Promise<void> {
    this.backfillDominantColorCategory()
      .then(() => this.recomputeRarityForAllCategories())
      .catch((e) => {
        this.logger.warn(
          `Boot-time backfill failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
    // A separate chain: it costs one electrs lookup per row, so it must not
    // hold back the rarity recompute.
    this.backfillMintValue().catch((e) => {
      this.logger.warn(
        `Mint-value backfill failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
  }

  /**
   * The value of the mint transaction's first output, in sats, read from
   * electrs `/tx/<txid>`. That is the value the cat was minted on (CAT-21
   * README: the mint assigns the cat to the first sat of the first output).
   * ord's `value` on `/cat/<n>` is the value of the output holding the cat
   * NOW (cat21-ord `index.rs`), which changes whenever the cat moves, so it
   * is never stored. Throws when electrs cannot answer: the caller retries
   * rather than store a value it could not read.
   */
  private async readMintOutputValue(txid: string): Promise<number> {
    const tx = await this.electrsClient.getTxIo(txid);
    if (tx === 'not-found' || tx === 'unknown') {
      throw new Error(`electrs could not read mint tx ${txid} (${tx})`);
    }
    const first = tx.vout[0];
    if (!first) {
      throw new Error(`mint tx ${txid} has no outputs`);
    }
    return first.value;
  }

  /** ord's detail for cat `n` plus its mint output value; null when ord does not know the cat. */
  private async fetchCat(n: number): Promise<SyncedCat | null> {
    const detail = await this.ordClient.getCat(n);
    if (!detail) return null;
    return { detail, mintValue: await this.readMintOutputValue(mintTxidOf(detail)) };
  }

  /** The `cats` row of a cat: ord's fields, its mint value, and what the parser renders from them. */
  private toRow({ detail, mintValue }: SyncedCat): typeof cats.$inferInsert {
    // ord serves block_hash inline on /cat/<n>, and always has a header
    // for an indexed inscription, so a missing hash means a malformed
    // response. Fail the pass instead of storing a cat that cannot be
    // rendered: cat numbering is contiguous, so skipping past one would
    // leave a hole nothing backfills. The next tick retries this cat.
    const blockHash = detail.block_hash;
    if (!blockHash) {
      throw new Error(`Cat #${detail.number} has no block_hash`);
    }
    const txid = mintTxidOf(detail);

    const parsed = Cat21ParserService.parse({
      txid,
      locktime: 21,
      weight: detail.weight,
      fee: detail.fee,
      status: { block_hash: blockHash },
    });

    const traits = parsed?.getTraits();
    const feeRate = detail.fee / (detail.weight / 4);
    // 'black'/'white' for genesis cats, 'fire'/'saturated' for the fee-rate
    // easter eggs, else one of red/orange/yellow/green/blue/purple/pink.
    // Never null: the column is nullable only so un-backfilled rows read null.
    const dominantColorCategory = getCatColorCategory(txid, blockHash, feeRate);

    return {
      catNumber: detail.number,
      txHash: txid,
      blockHash,
      blockHeight: detail.height,
      mintedAt: new Date(detail.timestamp * 1000),
      mintedBy: detail.minted_by,
      fee: detail.fee,
      weight: detail.weight,
      size: detail.size,
      feeRate,
      sat: detail.sat,
      value: mintValue,
      category: deriveCategory(detail.number),
      genesis: traits?.genesis ?? false,
      catColors: traits?.catColors ?? [],
      gender: traits?.gender ?? '',
      designIndex: traits?.designIndex,
      designPose: traits?.designPose,
      designExpression: traits?.designExpression,
      designPattern: traits?.designPattern,
      designFacing: traits?.designFacing,
      laserEyes: traits?.laserEyes,
      background: traits?.background,
      backgroundColors: traits?.backgroundColors ?? [],
      crown: traits?.crown,
      glasses: traits?.glasses,
      glassesColors: traits?.glassesColors ?? [],
      dominantColorCategory,
    };
  }

  /**
   * Fill `value` on rows where it is NULL with the mint output value. Walks
   * the table by cat number, so a row electrs cannot answer stays NULL and is
   * counted, and the walk moves on; the next boot retries it. The API reports
   * such a cat's value as null until then.
   */
  async backfillMintValue(): Promise<void> {
    let after = -1;
    let filled = 0;
    let failed = 0;
    while (true) {
      const rows = await this.drizzle.db
        .select({ catNumber: cats.catNumber, txHash: cats.txHash })
        .from(cats)
        .where(and(isNull(cats.value), gt(cats.catNumber, after)))
        .orderBy(asc(cats.catNumber))
        .limit(MINT_VALUE_BACKFILL_PAGE);
      if (rows.length === 0) break;

      for (let i = 0; i < rows.length; i += MINT_VALUE_BACKFILL_CONCURRENCY) {
        const chunk = rows.slice(i, i + MINT_VALUE_BACKFILL_CONCURRENCY);
        const results = await Promise.allSettled(chunk.map((r) => this.readMintOutputValue(r.txHash)));
        for (let j = 0; j < chunk.length; j++) {
          const r = results[j];
          if (r.status === 'rejected') {
            failed++;
            this.logger.warn(
              `Mint-value backfill: cat #${chunk[j].catNumber} left NULL: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
            );
            continue;
          }
          await this.drizzle.db
            .update(cats)
            .set({ value: r.value })
            .where(eq(cats.catNumber, chunk[j].catNumber));
          filled++;
        }
      }

      after = rows[rows.length - 1].catNumber;
      this.logger.log(`Mint-value backfill: ${filled} filled, ${failed} left NULL (up to #${after})`);
      if (rows.length < MINT_VALUE_BACKFILL_PAGE) break;
    }
    if (filled > 0 || failed > 0) {
      this.logger.log(`Mint-value backfill complete: ${filled} filled, ${failed} left NULL`);
    }
  }

  private async backfillDominantColorCategory(): Promise<void> {
    const BACKFILL_BATCH = 500;
    let total = 0;
    while (true) {
      const rows = await this.drizzle.db
        .select({
          catNumber: cats.catNumber,
          txHash: cats.txHash,
          blockHash: cats.blockHash,
          feeRate: cats.feeRate,
        })
        .from(cats)
        .where(isNull(cats.dominantColorCategory))
        .limit(BACKFILL_BATCH);

      if (rows.length === 0) break;

      // Group by computed color so each color costs one UPDATE instead of
      // one per row. Per-row updates were ~50ms × N — collapses to 7
      // queries per batch (one per color bucket + maybe one for NULL).
      const byCategory = new Map<string | null, number[]>();
      for (const row of rows) {
        const category = getCatColorCategory(row.txHash, row.blockHash, row.feeRate);
        const bucket = byCategory.get(category) ?? [];
        bucket.push(row.catNumber);
        byCategory.set(category, bucket);
      }
      for (const [category, catNumbers] of byCategory) {
        await this.drizzle.db
          .update(cats)
          .set({ dominantColorCategory: category })
          .where(inArray(cats.catNumber, catNumbers));
      }

      total += rows.length;
      this.logger.log(`Dominant-color backfill: updated ${total} cats so far`);

      if (rows.length < BACKFILL_BATCH) break;
    }
    if (total > 0) {
      this.logger.log(`Dominant-color backfill complete: ${total} cats updated`);
    }
  }

  @Interval(readSyncIntervalMsFromEnv())
  async handleSync() {
    await this.sync();
  }

  async sync() {
    if (this.syncing) {
      this.logger.debug('Sync already in progress, skipping');
      return;
    }

    this.syncing = true;
    // What the step now running fails with.
    let failsWith: SyncErrorCode = 'database-error';

    try {
      // 1. On first run, check DB. After that, use cached localMax (saves a query per tick).
      if (this.localMax < 0) {
        const [result] = await this.drizzle.db
          .select({ maxCatNumber: max(cats.catNumber) })
          .from(cats);
        this.localMax = result.maxCatNumber ?? -1;
      }

      // 2. Cats of a block that is no longer in the chain come first: the
      // numbers above them can only be right once they are.
      await this.repairReplacedCats();

      // 3. Check what ord has (HTTP call, no DB query)
      failsWith = 'ord-unavailable';
      const remoteMax = await this.ordClient.getLatestCatNumber();
      failsWith = 'unexpected';

      if (remoteMax <= this.localMax) {
        this.logger.debug(`Already up to date (local: #${this.localMax}, remote: #${remoteMax})`);
        this.lastSuccessAt = new Date();
        return;
      }

      const totalToSync = remoteMax - this.localMax;
      this.logger.log(`Syncing cats #${this.localMax + 1} to #${remoteMax} (${totalToSync} cats)`);

      let nextCatNumber = this.localMax + 1;
      let insertedCount = 0;
      // Set to the cat number ord failed on (rejected promise OR null
      // response). CAT-21 numbering is contiguous — no gaps by protocol —
      // so a null under the tip means ord is briefly out of sync (a fresh
      // mint whose /cat/<n> detail is 404-ing while /cats already returned
      // the id) or ord itself is broken. Either way, advancing past it
      // would permanently hide the cat because the next tick starts from
      // localMax+1. Stop the tick, log loudly, wait for ord to catch up.
      let firstMissing: number | null = null;

      while (nextCatNumber <= remoteMax) {
        // Fetch a batch of cats in parallel
        const batchEnd = Math.min(nextCatNumber + BATCH_SIZE, remoteMax + 1);
        const numbers = Array.from({ length: batchEnd - nextCatNumber }, (_, i) => nextCatNumber + i);

        const settled = await Promise.allSettled(
          numbers.map((n) => this.fetchCat(n)),
        );

        // Walk the batch in order. Take the contiguous prefix of
        // successful lookups; the first null / rejected result stops
        // the tick.
        const details: SyncedCat[] = [];
        for (let i = 0; i < settled.length; i++) {
          const r = settled[i];
          const detail = r.status === 'fulfilled' ? r.value : null;
          if (detail === null) {
            firstMissing = numbers[i];
            const reason = r.status === 'rejected'
              ? (r.reason instanceof Error ? r.reason.message : String(r.reason))
              : 'null (ord 404)';
            this.logger.error(
              `sync: ord could not resolve cat #${firstMissing} (${reason}). ` +
              `CAT-21 numbering is contiguous — refusing to advance past this gap. ` +
              `Will retry next tick; if this persists, check ord health.`,
            );
            break;
          }
          details.push(detail);
        }

        if (details.length === 0) break;

        const rows = details.map((cat) => this.toRow(cat));

        failsWith = 'database-error';
        // No IGNORE: a cat whose number or mint tx is already stored under
        // another one must stop the run, not go missing.
        await this.drizzle.db.insert(cats).values(rows);
        failsWith = 'unexpected';

        // Notify cache after each batch so paginated requests see progress during
        // long initial syncs (minutes-long on fresh deployments).
        const batchMax = rows[rows.length - 1].catNumber;
        this.cache.onNewCatsSynced(batchMax);

        insertedCount += details.length;
        // Advance ONLY by the number of contiguous successes — NOT by
        // numbers.length. If firstMissing tripped mid-batch, we've
        // only processed details.length cats and must not claim to
        // have synced past the gap.
        nextCatNumber += details.length;

        if (insertedCount % 100 < BATCH_SIZE) {
          this.logger.log(`Synced ${insertedCount}/${totalToSync} cats (up to #${nextCatNumber - 1})`);
        }

        // Stop the tick at the first gap; next tick retries from
        // nextCatNumber (= firstMissing).
        if (firstMissing !== null) break;
      }

      // Pin localMax to the last cat we ACTUALLY synced, not to
      // remoteMax. If a gap tripped mid-tick, remoteMax is past the
      // gap; pinning to it would advance past the missing cat and
      // permanently hide it. `nextCatNumber - 1` is either remoteMax
      // (no gaps, full sync) or firstMissing - 1 (gap tripped).
      this.localMax = nextCatNumber - 1;
      this.cache.onNewCatsSynced(this.localMax);

      failsWith = 'database-error';
      await this.refreshProofOfCatWork();
      failsWith = 'unexpected';

      if (firstMissing !== null) {
        this.logger.warn(
          `Sync partial: ${insertedCount} new cats (synced up to #${this.localMax}, ` +
          `stopped at #${firstMissing}; remote tip is #${remoteMax}). Retrying next tick.`,
        );
        // Not a success: while a cat cannot be read, the health answer turns stale.
        this.lastErrorAt = new Date();
        this.lastError = 'cat-unreadable';
      } else {
        this.logger.log(`Sync complete: ${insertedCount} new cats (synced up to #${remoteMax})`);
        this.lastSuccessAt = new Date();
      }

      if (insertedCount > 0) await this.rerankAfterSync();
    } catch (error) {
      this.lastErrorAt = new Date();
      this.lastError = error instanceof SyncStop ? error.code : failsWith;
      // An insert can be stored although its answer was lost; the next run
      // reads the maximum from the table again.
      this.localMax = -1;
      this.logger.error('Sync failed', error);
    } finally {
      this.syncing = false;
    }
  }

  /**
   * Replace the stored cats of blocks that are no longer in the chain, up to
   * `CHECKED_HEIGHTS` below the newest one, with what cat21-ord lists now.
   *
   * Everything is read before anything is written, and the hashes of the first
   * replaced block and of the tip are read again after it: when either changed
   * meanwhile, or a cat cannot be read, nothing is written and the next run
   * starts over. The old rows go and the new ones come in one transaction, so
   * no visitor sees a gap.
   *
   * Asks and bids are not touched: they name a coin, which the archivers check.
   */
  private async repairReplacedCats(): Promise<void> {
    const replaced = await findReplacedCats(this.drizzle, this.ordClient);
    if (!replaced) return;
    const { from, height, hash, floor } = replaced;

    const tip = await this.ordClient.getBlockHeight();
    if (tip === 'unknown') throw new SyncStop('ord-unavailable', 'cat21-ord names no block height');
    const tipHash = await readBlockHash(this.ordClient, tip);
    const newMax = await this.readFromOrd(() => this.ordClient.getLatestCatNumber());
    // The cats below `from` are unchanged, so cat21-ord lists at least those.
    if (newMax < from - 1) throw new SyncStop('ord-unavailable', `cat21-ord lists cats up to #${newMax}, expected at least #${from - 1}`);
    const rows: (typeof cats.$inferInsert)[] = [];
    for (let first = from; first <= newMax; first += BATCH_SIZE) {
      const numbers = Array.from({ length: Math.min(BATCH_SIZE, newMax - first + 1) }, (_, i) => first + i);
      for (const cat of await this.readFromOrd(() => Promise.all(numbers.map((n) => this.fetchCat(n))))) {
        if (!cat) throw new SyncStop('ord-unavailable', `cat21-ord lists cats up to #${newMax} but not every one from #${from}`);
        rows.push(this.toRow(cat));
      }
    }
    if ((await readBlockHash(this.ordClient, height)) !== hash || (await readBlockHash(this.ordClient, tip)) !== tipHash) {
      throw new SyncStop('ord-unavailable', 'the chain changed while the replaced cats were read');
    }

    const removed = await this.drizzle.db.transaction(async (tx) => {
      const [result] = await tx.delete(cats).where(and(gte(cats.catNumber, from), gt(cats.blockHeight, floor)));
      for (let i = 0; i < rows.length; i += BATCH_SIZE) await tx.insert(cats).values(rows.slice(i, i + BATCH_SIZE));
      return result.affectedRows;
    });
    this.localMax = newMax;
    this.cache.onCatsReplaced(from, this.localMax);
    this.logger.warn(`Blocks from height ${height} on were replaced: ${removed} stored cats from #${from} on removed, ${rows.length} stored anew`);
    await this.refreshProofOfCatWork();
    await this.rerankAfterSync();
  }

  /** Run a read of cat21-ord or electrs; its failure ends the run as `ord-unavailable`. */
  private async readFromOrd<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      throw new SyncStop('ord-unavailable', err instanceof Error ? err.message : String(err));
    }
  }

  /** The Proof of Cat Work is the sum of all stored mint fees. */
  private async refreshProofOfCatWork(): Promise<void> {
    const [sumResult] = await this.drizzle.db
      .select({ proofOfCatWork: sum(cats.fee) })
      .from(cats);
    this.cache.setProofOfCatWork(Number(sumResult.proofOfCatWork ?? 0));
  }

  /**
   * New cats shift the frequency tables of the categories they fall into, so
   * the ranks are computed again. A failure leaves the ranks as they are until
   * the next new cat and does not fail the sync.
   */
  private async rerankAfterSync(): Promise<void> {
    await this.recomputeRarityForAllCategories().catch((e) => {
      this.logger.warn(
        `Rarity recompute after sync failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
  }

  /**
   * Per-category OpenRarity scoring. Iterates every category, runs
   * `scoreAndRank` from ordpool-parser on the category's cats, writes
   * back `rarityBits` and `rarityRank`. Closed categories (where all
   * rows already have rarityRank set) could be skipped, but we re-score
   * every time anyway because the cost is small and it makes the boot
   * path simpler.
   *
   * Each cat is scored against the other cats in its category only —
   * sub1k cats never compete with sub10k cats. That's the user-visible
   * narrative ("each category is a distinct collection").
   *
   * Tokens for the scorer: every searchable trait surfaced as a string
   * attribute. Empty-string values get the parser's "absent" treatment;
   * `dominantColorCategory` null becomes `'none'` so it doesn't sort
   * against synthesized Null (genesis cats now have non-null colors
   * anyway, so this is defense in depth).
   */
  private async recomputeRarityForAllCategories(): Promise<void> {
    for (const category of CATEGORIES) {
      await this.recomputeRarityForCategory(category);
    }
  }

  private async recomputeRarityForCategory(category: string): Promise<void> {
    const rows = await this.drizzle.db
      .select({
        catNumber: cats.catNumber,
        genesis: cats.genesis,
        gender: cats.gender,
        designPose: cats.designPose,
        designExpression: cats.designExpression,
        designPattern: cats.designPattern,
        designFacing: cats.designFacing,
        laserEyes: cats.laserEyes,
        background: cats.background,
        crown: cats.crown,
        glasses: cats.glasses,
        dominantColorCategory: cats.dominantColorCategory,
      })
      .from(cats)
      .where(eq(cats.category, category));

    if (rows.length === 0) return;

    const tokens: RarityToken<number>[] = rows.map((r) => ({
      id: r.catNumber,
      attrs: {
        // Boolean genesis as string. Rare value ('true', ~0.4%) → ~8 bits
        // contribution; common 'false' → ~0 bits. Mirrors how the trait
        // is exposed in search.
        genesis:    r.genesis ? 'true' : 'false',
        gender:     r.gender,
        pose:       r.designPose,
        expression: r.designExpression,
        pattern:    r.designPattern,
        facing:     r.designFacing,
        eyes:       r.laserEyes,
        background: r.background,
        crown:      r.crown,
        glasses:    r.glasses,
        color:      r.dominantColorCategory ?? 'none',
      },
    }));

    // Strict total order via the `lower catNumber wins` tiebreaker.
    // Two cats can roll the same scored-trait combination (the trait
    // surface is finite), so without a tiebreaker their identical
    // scores would share a rank. The genesis cat holder's rule: in
    // a tie, the older cat is rarer. See
    // ordpool-parser/CAT21-RARITY-SCORE.md → Tiebreaker.
    const ranked = scoreAndRank(tokens, { tiebreaker: (a, b) => a - b });

    // Sequential UPDATEs. Acceptable on a single-instance backend with
    // current category sizes; the largest open category is sub250k
    // (potentially 150k rows), which would take ~7 minutes one-time on
    // a cold boot. Subsequent syncs only mint a handful of cats and
    // re-rank fast.
    for (const r of ranked) {
      await this.drizzle.db
        .update(cats)
        .set({ rarityBits: r.bits, rarityRank: r.rank })
        .where(eq(cats.catNumber, r.id));
      // Drop the in-memory cache entry so the next /api/cat/N request
      // re-reads the row (now with updated rarity) from the DB.
      this.cache.invalidateCat(r.id);
    }
    this.logger.log(`Rarity recomputed for category ${category}: ${ranked.length} cats ranked`);
  }
}
