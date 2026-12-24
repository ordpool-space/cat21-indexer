import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, inArray, isNotNull, isNull, SQL } from 'drizzle-orm';

import { catsArraysEqual } from '../shared/array-utils';
import {
  BackendNetworkString,
  isAddressOf,
  readBackendNetworkFromEnv,
} from '../shared/backend-network';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { readLiveCatsOrThrow, throwCatNotFound } from '../shared/orderbook-errors';
import { paginationOffset } from '../shared/pagination';
import { asks } from '../shared/drizzle/schema/asks';
import { asksArchive } from '../shared/drizzle/schema/orderbook-archive';
import {
  CANCELLED,
  closureColumnValues,
  OrderbookClosure,
  SUPERSEDED,
} from '../shared/drizzle/schema/orderbook-closure';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { CreateAskDto } from './dto/create-ask.dto';
import { AskDto, PaginatedAsksDto } from './dto/ask.dto';

@Injectable()
export class AsksService {
  private readonly logger = new Logger(AsksService.name);
  private readonly backendNetwork: BackendNetworkString = readBackendNetworkFromEnv();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ordClient: OrdClientService,
    private readonly electrsClient: ElectrsClientService,
  ) {
    this.logger.log(`AsksService: BACKEND_NETWORK = ${this.backendNetwork}`);
  }

  /**
   * Create (or overwrite) the active ask for a cat UTXO.
   *
   * Auth: caller must have passed the Cat21SessionGuard, which puts
   * the verified `sellerOrdinalsAddress` on the request and hands it
   * to this service via the second arg. This service asserts the
   * session address matches `dto.ordinalsAddress` as defence in depth.
   *
   * Check order — CHEAP first so spammers can't burn CPU:
   *
   *   1. Network match (constant equality, sub-µs).
   *   2. Session address == DTO ordinals address.
   *   3. Headline-membership (`catNumber` ∈ `cats`).
   *   3a. `payTo` is an address of this network.
   *   3b. The seller holds the UTXO: electrs `/tx/<txid>` says output
   *       `catVout` pays `dto.ordinalsAddress`. One request, and it runs
   *       before ord: the cats-bundle read below costs one `/inscription`
   *       request per cat on the UTXO, so only the UTXO's holder can make
   *       the backend pay that.
   *   4. On-chain cross-check via ord — TWO lookups:
   *        a. `/output/<outpoint>` returns the live `cats` array.
   *           If it drifts from what the seller submitted, reject.
   *        b. `/cat/N` + `/inscription/id` for the headline cat's
   *           current owning address (proves the seller controls
   *           the UTXO right now, not just at session-sign time).
   *   5. Upsert.
   *
   * Any step that fails throws `BadRequestException` with a code the
   * frontend surfaces to the seller. No partial writes.
   */
  async create(dto: CreateAskDto, sellerOrdinalsAddress: string): Promise<AskDto> {
    // (1) Network — cheap fail-fast.
    if (dto.network !== this.backendNetwork) {
      throw new BadRequestException({
        code: 'network-mismatch',
        detail: `Ask targets network=${dto.network}; this backend serves ${this.backendNetwork}.`,
      });
    }

    // (2) Session-address ↔ DTO ordinals-address match. The controller
    //     also checks this via the guard's verified address, but a
    //     defence-in-depth assert here means the service can't be
    //     misused by a future caller that skips the guard check.
    if (dto.ordinalsAddress !== sellerOrdinalsAddress) {
      throw new BadRequestException({
        code: 'session-address-mismatch',
        detail: 'Session token proves control of a different address than dto.ordinalsAddress.',
      });
    }

    // (3) Headline membership — the SDK enforces this pre-sign, but
    //     defence in depth: a client bypassing the SDK could hand us
    //     a headline outside the bundle to hide a lower-numbered cat.
    if (!dto.cats.includes(dto.catNumber)) {
      throw new BadRequestException({
        code: 'headline-not-in-bundle',
        detail: `catNumber ${dto.catNumber} is not a member of cats [${dto.cats.join(',')}]`,
      });
    }

    // (3a) A buyer's page builds its payment to this address.
    if (!isAddressOf(this.backendNetwork, dto.payTo)) {
      throw new BadRequestException({
        code: 'invalid-pay-to',
        detail: `The payment address is not a valid ${this.backendNetwork} address.`,
      });
    }

    // (3b) The seller holds the UTXO, read from electrs before any ord
    //      request: the bundle read in (4a) fans out one /inscription
    //      request per cat riding on the outpoint, so a session for one
    //      address must not be able to point it at someone else's UTXO.
    const tx = await this.electrsClient.getTxIo(dto.catTxid);
    if (tx === 'unknown') {
      throw new BadRequestException({
        code: 'outpoint-lookup-failed',
        detail: 'The coin could not be checked right now. Please try again in a moment.',
      });
    }
    const output = tx === 'not-found' ? undefined : tx.vout[dto.catVout];
    if (!output) {
      throwCatNotFound(`UTXO ${dto.catTxid}:${dto.catVout} does not exist on chain.`);
    }
    if (output.address?.toLowerCase() !== dto.ordinalsAddress.toLowerCase()) {
      throw new BadRequestException({
        code: 'not-current-owner',
        detail: `${dto.ordinalsAddress} does not hold the UTXO ${dto.catTxid}:${dto.catVout}.`,
      });
    }

    // (4a) On-chain: fetch the live cats bundle on the UTXO.
    const liveCats = await readLiveCatsOrThrow(
      this.ordClient,
      this.logger,
      dto.catTxid,
      dto.catVout,
      'If the cat just moved, re-sign against the new outpoint.',
    );
    if (!catsArraysEqual(liveCats, dto.cats)) {
      throw new BadRequestException({
        code: 'cats-bundle-drift',
        detail:
          `You signed for cats=[${dto.cats.join(',')}] but the UTXO now carries ` +
          `[${liveCats.join(',')}]. Re-sign against the current bundle.`,
      });
    }

    // (5b) On-chain: cross-check that the seller actually controls
    //      the UTXO. The headline cat's current owner is the whole
    //      UTXO's owner (all cats on one UTXO share one spending
    //      key).
    let current;
    try {
      current = await this.ordClient.getCatCurrentLocation(dto.catNumber);
    } catch (err) {
      this.logger.warn(`ord lookup failed for cat #${dto.catNumber}: ${err instanceof Error ? err.message : err}`);
      throw new BadRequestException({
        code: 'ord-lookup-failed',
        detail: 'On-chain owner check could not complete. Try again in a moment.',
      });
    }
    if (!current) {
      throw new BadRequestException({
        code: 'cat-not-found',
        detail: `Cat #${dto.catNumber} not found on ord (or sits at an unspendable output).`,
      });
    }
    // Address equality with lowercase normalization — bech32 addresses
    // are canonical-lowercase, but any HRP-case drift between ord and
    // the DTO would false-negative the equality check.
    if (current.ordinalsAddress.toLowerCase() !== dto.ordinalsAddress.toLowerCase()) {
      throw new BadRequestException({
        code: 'not-current-owner',
        detail: `Signature is valid, but ${dto.ordinalsAddress} is not the current owner of cat #${dto.catNumber}.`,
      });
    }
    if (current.txid !== dto.catTxid.toLowerCase() || current.vout !== dto.catVout) {
      throw new BadRequestException({
        code: 'outpoint-mismatch',
        detail:
          `Cat has moved since you signed. Current outpoint is ${current.txid}:${current.vout}, ` +
          `signature pinned ${dto.catTxid}:${dto.catVout}. Re-sign against the current UTXO.`,
      });
    }

    // (5) Archive the row this asking again replaces, then upsert. UTXO
    //     uniqueness: a asking again at a new price replaces the old row
    //     atomically, and the replaced price stays in `asks_archive`
    //     as `superseded`. Server-assigns `signedAt`
    //     (used by the archiver's id+signedAt race-safe move to the archive) and
    //     stores an empty `signature`: an ask carries no signature of its
    //     own, the session token authenticates the seller.
    const catsSorted = [...new Set(dto.cats)].sort((a, b) => a - b);
    const insertedSignedAt = Math.floor(Date.now() / 1000);
    const row = {
      catNumber: dto.catNumber,
      cats: catsSorted,
      network: dto.network,
      askSats: dto.askSats,
      payTo: dto.payTo,
      catTxid: dto.catTxid,
      catVout: dto.catVout,
      ordinalsAddress: dto.ordinalsAddress,
      signedAt: insertedSignedAt,
      signature: '',
    };
    await this.drizzle.db.transaction(async (tx) => {
      const replaced = await tx
        .select()
        .from(asks)
        .where(
          and(
            eq(asks.network, dto.network),
            eq(asks.catTxid, dto.catTxid),
            eq(asks.catVout, dto.catVout),
          ),
        )
        .for('update');
      if (replaced.length > 0) {
        await tx
          .insert(asksArchive)
          .values(replaced.map((r) => toAskArchiveRow(r, SUPERSEDED)));
      }
      await tx
        .insert(asks)
        .values({
          catNumber: row.catNumber,
          catsOnUtxo: row.cats,
          headlineCatNumber: row.catNumber,
          network: row.network,
          askSats: row.askSats,
          payTo: row.payTo,
          catTxid: row.catTxid,
          catVout: row.catVout,
          ordinalsAddress: row.ordinalsAddress,
          signedAt: row.signedAt,
          signature: row.signature,
        })
        .onDuplicateKeyUpdate({
          set: {
            catNumber: row.catNumber,
            catsOnUtxo: row.cats,
            headlineCatNumber: row.catNumber,
            askSats: row.askSats,
            payTo: row.payTo,
            ordinalsAddress: row.ordinalsAddress,
            signedAt: row.signedAt,
            signature: row.signature,
          },
        });
    });

    // Read back — MySQL/mysql2 doesn't return the inserted row on
    // ON DUPLICATE KEY UPDATE, and we need `id` + `createdAt` for the
    // response. Query by the new uniqueness key (network + outpoint).
    const persisted = await this.findByOutpoint(dto.network, dto.catTxid, dto.catVout);
    if (!persisted) {
      // Would only happen when an archiver run moves the row to the archive concurrently —
      // return 400-ish to force the client to retry.
      throw new BadRequestException({
        code: 'persist-race',
        detail: 'Ask was accepted but disappeared before read-back. Retry.',
      });
    }
    return persisted;
  }

  /**
   * Return the active ask for a specific cat. Under v3 the same
   * cat can appear as headline OR as a bundle member — a lookup by
   * cat number resolves the FIRST ask where the cat is on the
   * UTXO. Used by the frontend's per-cat details badge.
   */
  async findByCatNumber(catNumber: number): Promise<AskDto | null> {
    // Fast path: headline match. Vast majority of the time, a lookup
    // for cat #42 wants the ask where 42 IS the headline. If a
    // seller listed 42 as a bundle-mate of a lower cat, the headline
    // lookup won't find it — the frontend can call findByOutpoint
    // once it has the outpoint from ord.
    const rows = await this.drizzle.db
      .select()
      .from(asks)
      .where(eq(asks.catNumber, catNumber))
      // An ask of an earlier holder can still be open; posting one requires
      // holding the cat, so the newest is the current one.
      .orderBy(desc(asks.signedAt), desc(asks.createdAt))
      .limit(1);
    if (rows.length === 0) return null;
    return this.rowToDto(rows[0]);
  }

  /**
   * Look up the ask at a specific UTXO (network + outpoint).
   * The v3 uniqueness key. Used post-insert for read-back.
   */
  async findByOutpoint(network: string, catTxid: string, catVout: number): Promise<AskDto | null> {
    const rows = await this.drizzle.db
      .select()
      .from(asks)
      .where(
        and(
          eq(asks.network, network),
          eq(asks.catTxid, catTxid),
          eq(asks.catVout, catVout),
        ),
      )
      .limit(1);
    if (rows.length === 0) return null;
    return this.rowToDto(rows[0]);
  }

  /**
   * Paginated feed of active asks, most-recently-signed first.
   * Bounded page size to keep the query cheap and prevent scraping
   * pressure — 100 rows/page hard cap.
   */
  async findPaginated(itemsPerPage: number, currentPage: number): Promise<PaginatedAsksDto> {
    const offset = paginationOffset(itemsPerPage, currentPage);
    const [rows, [{ total }]] = await Promise.all([
      this.drizzle.db
        .select()
        .from(asks)
        .orderBy(desc(asks.signedAt))
        .limit(itemsPerPage)
        .offset(offset),
      this.drizzle.db.select({ total: count() }).from(asks),
    ]);
    return {
      total,
      currentPage,
      itemsPerPage,
      items: rows.map((r) => this.rowToDto(r)),
    };
  }

  /**
   * Close an ask by cat number (server-side; no signature required) and
   * archive it with `closure`. The archiver uses `archiveByIdIfUnchanged`
   * instead to avoid the read-then-close race that would close a
   * freshly-upserted row.
   */
  async archiveByCatNumber(catNumber: number, closure: OrderbookClosure): Promise<boolean> {
    return this.archiveWhere(eq(asks.catNumber, catNumber), closure);
  }

  /**
   * Ownership-scoped cancel used by the public DELETE route: archives every
   * open ask for the cat whose `ordinalsAddress` is the caller's
   * session-verified address as `cancelled`. Returns `true` if one was closed,
   * `false` if none matched (already closed, wrong address, or wrong cat).
   */
  async cancelByCatNumberIfOwnedBy(catNumber: number, ordinalsAddress: string): Promise<boolean> {
    // Every open ask of this owner for the cat, whichever coin it names. The ids
    // are read first: no index covers cat_number, so a locking read by cat
    // number would lock the whole table.
    const own = await this.drizzle.db
      .select({ id: asks.id })
      .from(asks)
      .where(and(eq(asks.catNumber, catNumber), eq(asks.ordinalsAddress, ordinalsAddress)));
    if (own.length === 0) return false;
    return this.archiveWhere(
      and(inArray(asks.id, own.map((r) => r.id)), eq(asks.ordinalsAddress, ordinalsAddress)),
      CANCELLED,
    );
  }

  /**
   * Close an ask by its server-assigned id + expected signedAt and archive
   * it with `closure`. Used exclusively by the archiver: guarantees the row it
   * closes is the one it read (the archiver captured `id` at snapshot time). If
   * a seller re-lists between the archiver's snapshot and this call,
   * `onDuplicateKeyUpdate` swaps `signedAt`; the WHERE no longer matches, so
   * the fresh row stays open. Returns whether a row was closed.
   */
  async archiveByIdIfUnchanged(id: string, signedAt: number, closure: OrderbookClosure): Promise<boolean> {
    return this.archiveWhere(and(eq(asks.id, id), eq(asks.signedAt, signedAt)), closure);
  }

  /**
   * Move every row matching `where` from `asks` to `asks_archive` in
   * one transaction: lock the rows, copy them with `closure`, then remove
   * them from the open book. Every path that closes an ask goes through
   * here or through the superseding upsert in `create`, so no ask leaves
   * the open book without an archive row.
   */
  private async archiveWhere(where: SQL | undefined, closure: OrderbookClosure): Promise<boolean> {
    return this.drizzle.db.transaction(async (tx) => {
      const rows = await tx.select().from(asks).where(where).for('update');
      if (rows.length === 0) return false;
      await tx.insert(asksArchive).values(rows.map((r) => toAskArchiveRow(r, closure)));
      await tx.delete(asks).where(inArray(asks.id, rows.map((r) => r.id)));
      return true;
    });
  }

  /** Settle txids archived in `asks_archive` without a confirming block yet (`SettleConfirmationStore`). */
  async unconfirmedSettleTxids(limit: number): Promise<string[]> {
    const rows = await this.drizzle.db
      .selectDistinct({ txid: asksArchive.settleTxid })
      .from(asksArchive)
      .where(and(isNotNull(asksArchive.settleTxid), isNull(asksArchive.settleBlockHeight)))
      .limit(limit);
    return rows.flatMap((r) => (r.txid === null ? [] : [r.txid]));
  }

  /** Record the block that confirmed `txid` on every `asks_archive` row naming it. */
  async recordSettleBlock(txid: string, block: { height: number; time: number }): Promise<void> {
    await this.drizzle.db
      .update(asksArchive)
      .set({ settleBlockHeight: block.height, settleBlockTime: block.time })
      .where(and(eq(asksArchive.settleTxid, txid), isNull(asksArchive.settleBlockHeight)));
  }

  /**
   * Row → DTO. `createdAt` becomes an ISO-8601 string (portable
   * timestamp format for JSON clients).
   */
  private rowToDto(row: typeof asks.$inferSelect): AskDto {
    return {
      id: row.id,
      catNumber: row.catNumber,
      cats: row.catsOnUtxo,
      network: row.network,
      askSats: row.askSats,
      payTo: row.payTo,
      catTxid: row.catTxid,
      catVout: row.catVout,
      ordinalsAddress: row.ordinalsAddress,
      signedAt: row.signedAt,
      signature: row.signature,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

/**
 * A `asks` row plus how it closed, as a `asks_archive` row. The row's
 * version opened at `signedAt`, which every asking again resets.
 */
function toAskArchiveRow(
  row: typeof asks.$inferSelect,
  closure: OrderbookClosure,
): typeof asksArchive.$inferInsert {
  const { id, ...rest } = row;
  return {
    ...rest,
    askId: id,
    openedAt: new Date(row.signedAt * 1000),
    ...closureColumnValues(closure),
  };
}
