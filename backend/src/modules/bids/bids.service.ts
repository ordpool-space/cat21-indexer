import { randomUUID } from 'node:crypto';

import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { and, asc, count, desc, eq, getTableColumns, inArray, isNotNull, isNull, or, SQL, sql } from 'drizzle-orm';
import { validateCat21BidPsbt, verifyBidInputSignatures } from 'ordpool-sdk/cat21-validation';

import { catsArraysEqual } from '../shared/array-utils';
import {
  BackendNetworkString,
  readBackendNetworkFromEnv,
  toSdkNetwork,
} from '../shared/backend-network';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { readLiveCatsOrThrow } from '../shared/orderbook-errors';
import { paginationOffset } from '../shared/pagination';
import { retryOnDeadlock } from '../shared/drizzle/retry-on-deadlock';
import { bidFunding } from '../shared/drizzle/schema/bid-funding';
import { bids, UnconfirmedFunding } from '../shared/drizzle/schema/bids';
import { bidsArchive } from '../shared/drizzle/schema/orderbook-archive';
import {
  CANCELLED,
  closureColumnValues,
  OrderbookClosure,
  SUPERSEDED,
} from '../shared/drizzle/schema/orderbook-closure';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { publishablePsbt } from './bid-psbt';
import { BidDto, PaginatedBidsDto } from './dto/bid.dto';
import { CreateBidDto } from './dto/create-bid.dto';

/**
 * Orderbook spam floor. Bids below this are rejected outright — a
 * useful anti-spam gate before we spend electrs cycles on liveness
 * checks. Tuned to be well below any realistic cat price today
 * (1 000 sats ≈ $0.60) while still filtering "0-sat troll bids" that
 * cost the seller nothing to accept and pollute the display.
 */
const ORDERBOOK_FLOOR_SATS = 1_000;

/**
 * Buyer coins one bid may spend. Our own bid builder funds a bid with one coin;
 * every further one costs chain reads on each post and each archiver run.
 */
export const MAX_BUYER_INPUTS = 20;

/**
 * Inputs the unconfirmed funding txs of one bid may have together. Each is
 * stored with the bid and read by the archiver until the funding confirms. A
 * buyer paid by a larger batch bids once it is confirmed.
 */
export const MAX_TRACKED_PARENTS = 100;

/** An open bid as the API lists it: every column but the archiver's `unconfirmedFunding`. */
type ListedBid = Omit<typeof bids.$inferSelect, 'unconfirmedFunding'>;
const { unconfirmedFunding: _archiverOnly, ...LISTED_BID_COLUMNS } = getTableColumns(bids);

@Injectable()
export class BidsService {
  private readonly logger = new Logger(BidsService.name);
  private readonly backendNetwork: BackendNetworkString = readBackendNetworkFromEnv();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ordClient: OrdClientService,
    private readonly electrsClient: ElectrsClientService,
  ) {
    this.logger.log(`BidsService: BACKEND_NETWORK = ${this.backendNetwork}`);
  }

  get network(): BackendNetworkString {
    return this.backendNetwork;
  }

  /**
   * Post (or overwrite) a buyer's bid on a cat UTXO.
   *
   * Check order — CHEAP → EXPENSIVE:
   *
   *   1. Network match.
   *   2. Headline membership (headline ∈ cats).
   *   3. Floor price (spam guard).
   *   4. PSBT decode, reduced to what a bid publishes (`publishablePsbt`);
   *      every later check reads those bytes, and those bytes are stored.
   *   4b. Input/output count and repeated coins, which the SDK doesn't cap.
   *   5. SDK validateCat21BidPsbt — single source of truth for the
   *      full PSBT-vs-DTO consistency chain (seller input, sighash,
   *      buyer signatures, seller payment address + floor, cat output
   *      address, exact bidSats price, buyer change address).
   *   6. Electrs — buyer inputs must be live outpoints (phantom-input
   *      rejection).
   *   7. Ord `/output/<outpoint>` — cats-bundle drift check.
   *   8. Replace the bids this one takes the place of, and store it.
   */
  async create(dto: CreateBidDto): Promise<BidDto> {
    // (1) Network fail-fast.
    if (dto.network !== this.backendNetwork) {
      throw new BadRequestException({
        code: 'network-mismatch',
        detail: `Bid targets network=${dto.network}; this backend serves ${this.backendNetwork}.`,
      });
    }

    // (2) Headline membership.
    if (!dto.cats.includes(dto.headlineCatNumber)) {
      throw new BadRequestException({
        code: 'headline-not-in-bundle',
        detail: `headlineCatNumber ${dto.headlineCatNumber} is not a member of cats [${dto.cats.join(',')}]`,
      });
    }

    // (3) Orderbook floor.
    if (dto.bidSats < ORDERBOOK_FLOOR_SATS) {
      throw new BadRequestException({
        code: 'bid-below-orderbook-floor',
        detail:
          `bidSats=${dto.bidSats} is below the orderbook floor of ${ORDERBOOK_FLOOR_SATS} sats. ` +
          'Very-low-price bids are rejected as spam.',
      });
    }

    // (4) PSBT decode + shape.
    let psbtBytes: Uint8Array;
    try {
      psbtBytes = base64.decode(dto.psbtBase64);
    } catch (err) {
      throw new BadRequestException({
        code: 'psbt-malformed',
        detail: `PSBT base64 decode failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    let tx: btc.Transaction;
    try {
      psbtBytes = publishablePsbt(psbtBytes);
      tx = btc.Transaction.fromPSBT(psbtBytes, {
        allowUnknowInput: true,
        allowUnknowOutput: true,
      });
    } catch (err) {
      throw new BadRequestException({
        code: 'psbt-malformed',
        detail: `PSBT parse failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    // (5) Shape guards not covered by the SDK validator. The SDK
    //     iterates buyer inputs from index 1..N so a 1-input PSBT
    //     silently passes its buyer-signature loop; a orderbook
    //     bid MUST have at least one buyer funding input. The SDK
    //     also doesn't cap the upper output count, but a legitimate
    //     bid has exactly 2 or 3 outputs (cat, seller-payment,
    //     optional buyer-change); more is either malformed or an
    //     unknown protocol variant we don't index.
    if (tx.inputsLength < 2) {
      throw new BadRequestException({
        code: 'psbt-shape-invalid',
        detail: 'PSBT must have input 0 = seller cat UTXO plus at least one buyer funding input',
      });
    }
    if (tx.inputsLength > 1 + MAX_BUYER_INPUTS) {
      throw new BadRequestException({
        code: 'psbt-shape-invalid',
        detail: `PSBT may have at most ${MAX_BUYER_INPUTS} buyer funding inputs`,
      });
    }
    const buyerCoins = this.buyerCoins(tx);
    if (new Set([`${dto.catTxid}:${dto.catVout}`, ...buyerCoins.map((c) => `${c.txid}:${c.vout}`)]).size !== tx.inputsLength) {
      throw new BadRequestException({
        code: 'psbt-shape-invalid',
        detail: 'PSBT must spend each coin once',
      });
    }
    if (tx.outputsLength < 2 || tx.outputsLength > 3) {
      throw new BadRequestException({
        code: 'psbt-shape-invalid',
        detail: 'PSBT must have 2 or 3 outputs (cat, seller-payment, optional buyer-change)',
      });
    }

    const sdkNetwork = toSdkNetwork(dto.network);

    // (6) Structural SDK gate — parses the PSBT and checks every semantic
    //     invariant against the DTO (input 0 outpoint, seller-input postage,
    //     finalised buyer inputs whose signatures commit SIGHASH_ALL,
    //     Output 0 postage + script, Output 1 address + floor, Output 2
    //     buyer-change address, exact-price). No input carries a sighashType
    //     field: ord's `wallet offer accept` rejects any that does, so the
    //     buyer inputs are finalised and the flag byte rides inside each
    //     signature. No chain yet: a DTO/shape mismatch is cheap to catch and
    //     must surface as its own reason before any electrs round-trip.
    const sdkResult = validateCat21BidPsbt({
      psbt: psbtBytes,
      expectedSellerUtxo: { txid: dto.catTxid, vout: dto.catVout },
      floorPriceSats: 0,
      expectedSellerPaymentAddress: dto.sellerPaymentAddress as never,
      expectedBuyerReceiveAddress: dto.buyerOrdinalsAddress as never,
      expectedBuyerChangeAddress: dto.buyerPaymentAddress as never,
      expectedExactPrice: dto.bidSats,
      network: sdkNetwork,
    });
    if (!sdkResult.ok) {
      throw new BadRequestException({
        code: `psbt-${sdkResult.reason}`,
        detail: sdkResult.detail ?? `SDK validator rejected: ${sdkResult.reason}`,
      });
    }

    // (6a) Fetch the TRUE prevout of every input from electrs. The PSBT's own
    //      witnessUtxo is attacker-controlled and must never be the source for
    //      a sighash, so the chain prevout is read here and the crypto gate
    //      (6c) verifies against it. Fail CLOSED: a phantom txid (not-found)
    //      is unspendable, and an electrs blip (unknown) is rejected too — a
    //      bid we cannot verify against the chain is not accepted (the buyer
    //      retries). The spend probe (6b) still runs for the spent-vout case a
    //      `/tx` read cannot see (a consumed output's tx still exists).
    //      Each tx is read once per post, however many inputs name it.
    const chain = this.electrsClient.readingEachTxOnce();
    const prevouts = new Map<string, { script: Uint8Array; amountSats: number }>();
    for (let i = 0; i < tx.inputsLength; i++) {
      const op = this.inputOutpoint(tx, i);
      if (!op) continue;
      const { txid: inpTxid, vout: inpVout } = op;
      const pv = await chain.getPrevout(inpTxid, inpVout);
      if (pv === 'not-found') {
        throw new BadRequestException({
          code: 'psbt-buyer-input-unspendable',
          detail:
            `PSBT input ${i} (${inpTxid}:${inpVout}) is unspendable — the txid is unknown to ` +
            'electrs (never broadcast / orphaned) or the vout is out of range.',
        });
      }
      if (pv === 'unknown') {
        throw new BadRequestException({
          code: 'prevout-fetch-failed',
          detail:
            `Could not read input ${i} (${inpTxid}:${inpVout}) from the chain to verify the ` +
            'bid signatures. Transient; retry in a moment.',
        });
      }
      prevouts.set(`${inpTxid}:${inpVout}`, pv);
    }

    // (6c) Cryptographic gate: pin each witnessUtxo to the chain prevout and
    //      verify every buyer signature against the real BIP-143/341 sighash.
    //      This is what turns "a signature is present" (6) into "the signature
    //      is real and spends the coin it names" — a bid with random bytes as
    //      its signature, or a lied-about input value, is rejected here.
    const sigResult = verifyBidInputSignatures(psbtBytes, prevouts);
    if (!sigResult.ok) {
      throw new BadRequestException({
        code: `psbt-${sigResult.reason}`,
        detail: `input ${sigResult.inputIndex}: ${sigResult.detail}`,
      });
    }

    // (6b) Buyer inputs must reference outpoints that actually exist
    //      on chain and are still spendable. Rejects the phantom-input
    //      adversarial pattern (attacker POSTs a bid whose funding
    //      inputs reference a made-up txid → getOutpointStatus returns
    //      'spent' for the phantom → reject at insert). Legitimate bids
    //      always pass: the
    //      buyer wouldn't have been able to sign against a UTXO
    //      they don't own. Cost: 1..N electrs HTTP calls per POST
    //      (N = buyer input count, typically 1-3). 'unknown' (electrs
    //      blip) is fail-safe: don't reject a legitimate bid because
    //      electrs momentarily 500'd; the archiver catches truly
    //      broken bids later.
    for (let i = 1; i < tx.inputsLength; i++) {
      const op = this.inputOutpoint(tx, i);
      if (!op) continue;
      const { txid: inpTxid, vout: inpVout } = op;
      const status = await chain.getOutpointStatus(inpTxid, inpVout);
      if (status === 'spent') {
        throw new BadRequestException({
          code: 'psbt-buyer-input-unspendable',
          detail:
            `PSBT input ${i} (${inpTxid}:${inpVout}) is unspendable — either the txid is ` +
            `unknown to electrs (never broadcast / orphaned) or the vout was already spent.`,
        });
      }
      // 'unspent' → ok, continue.
      // 'unknown' → fail-safe, don't reject a legitimate bid on an
      //             electrs blip. Archiver catches this later if the
      //             input is truly bad.
    }

    // (6d) Record every buyer funding tx that is still unconfirmed, with the
    //      outpoints it spends. A bid with unconfirmed funding is accepted
    //      like any other; this record is what lets the archiver close it
    //      once a replacement of that funding tx confirms (`funding-replaced`),
    //      because the replaced tx itself is then gone from the index. A read
    //      that fails here records nothing for that tx: the bid is still
    //      valid, it only keeps the archiver from seeing a later replacement.
    const unconfirmedFunding = await this.readUnconfirmedFunding(chain, tx);

    // (7) Ord cats-bundle check.
    const liveCats = await readLiveCatsOrThrow(this.ordClient, this.logger, dto.catTxid, dto.catVout, '');
    if (!catsArraysEqual(liveCats, dto.cats)) {
      throw new BadRequestException({
        code: 'cats-bundle-drift',
        detail:
          `Buyer signed for cats=[${dto.cats.join(',')}] but the UTXO now carries ` +
          `[${liveCats.join(',')}]. Re-bid against the current bundle.`,
      });
    }

    // (8) Every signature and coin above is verified, so this bid may take the
    //     place of others. It replaces the buyer's own bid on this cat coin
    //     and every bid on it that spends one of the same buyer coins, because
    //     only one of those could ever settle. The replaced ones stay in
    //     `bids_archive` as `superseded`.
    const catsSorted = [...new Set(dto.cats)].sort((a, b) => a - b);
    const bid = {
      network: dto.network,
      catTxid: dto.catTxid,
      catVout: dto.catVout,
      catsOnUtxo: catsSorted,
      headlineCatNumber: dto.headlineCatNumber,
      bidSats: dto.bidSats,
      buyerOrdinalsAddress: dto.buyerOrdinalsAddress,
      buyerPaymentAddress: dto.buyerPaymentAddress,
      sellerPaymentAddress: dto.sellerPaymentAddress,
      psbtBase64: base64.encode(psbtBytes),
      unconfirmedFunding,
    };
    await retryOnDeadlock(() => this.replaceAndStore(bid, buyerCoins));

    // Read-back — MySQL doesn't surface the row on ON DUPLICATE KEY UPDATE.
    const persisted = await this.findByOutpointAndBuyer(
      dto.network,
      dto.catTxid,
      dto.catVout,
      dto.buyerOrdinalsAddress,
    );
    if (!persisted) {
      throw new BadRequestException({
        code: 'persist-race',
        detail: 'Bid was accepted but disappeared before read-back. Retry.',
      });
    }
    return persisted;
  }

  /**
   * Store a verified bid and archive the bids it replaces, in one transaction.
   *
   * The claim on the coins comes first and locks them, so of two bids posted at
   * the same moment with the same coin the second waits here, then finds the
   * first and replaces it. The coins are claimed in one fixed order, so two
   * bids cannot each hold a coin the other waits for; the index gaps InnoDB
   * locks can still deadlock, which is why the caller runs this through
   * `retryOnDeadlock`.
   */
  private async replaceAndStore(bid: typeof bids.$inferInsert, coins: { txid: string; vout: number }[]): Promise<void> {
    const newId = randomUUID();
    const claims = coins
      .map((c) => ({ network: bid.network, catTxid: bid.catTxid, catVout: bid.catVout, fundingTxid: c.txid, fundingVout: c.vout, bidId: newId }))
      .sort((a, b) => (a.fundingTxid === b.fundingTxid ? a.fundingVout - b.fundingVout : a.fundingTxid < b.fundingTxid ? -1 : 1));
    const claimed = and(
      eq(bidFunding.network, bid.network),
      eq(bidFunding.catTxid, bid.catTxid),
      eq(bidFunding.catVout, bid.catVout),
      or(...coins.map((c) => and(eq(bidFunding.fundingTxid, c.txid), eq(bidFunding.fundingVout, c.vout)))),
    );
    await this.drizzle.db.transaction(async (tx) => {
      // Locks each coin's row and leaves its holder in place, to be read next.
      await tx.insert(bidFunding).values(claims).onDuplicateKeyUpdate({ set: { bidId: sql`${bidFunding.bidId}` } });
      const holders = await tx.select({ bidId: bidFunding.bidId }).from(bidFunding).where(claimed).for('update');
      const replaced = await tx
        .select()
        .from(bids)
        .where(
          and(
            ...this.outpointPredicates(bid.network, bid.catTxid, bid.catVout),
            or(eq(bids.buyerOrdinalsAddress, bid.buyerOrdinalsAddress), inArray(bids.id, holders.map((h) => h.bidId))),
          ),
        )
        .for('update');
      if (replaced.length > 0) {
        await tx.insert(bidsArchive).values(replaced.map((r) => toBidArchiveRow(r, SUPERSEDED)));
      }
      const others = replaced.filter((r) => r.buyerOrdinalsAddress !== bid.buyerOrdinalsAddress);
      if (others.length > 0) await tx.delete(bids).where(inArray(bids.id, others.map((r) => r.id)));
      // The buyer's own row keeps its id across re-bids.
      const id = replaced.find((r) => r.buyerOrdinalsAddress === bid.buyerOrdinalsAddress)?.id ?? newId;
      // A re-bid opens a new version of the bid; `createdAt` is when this
      // version entered the book (the replaced one is archived with its own).
      await tx.insert(bids).values({ ...bid, id }).onDuplicateKeyUpdate({ set: { ...bid, createdAt: new Date() } });
      const released = [...new Set([...holders.map((h) => h.bidId), ...replaced.map((r) => r.id)])];
      await tx.delete(bidFunding).where(inArray(bidFunding.bidId, released));
      await tx.insert(bidFunding).values(claims.map((c) => ({ ...c, bidId: id })));
    });
  }

  /** The (network, cat outpoint) predicates every single-outpoint query shares. */
  private outpointPredicates(network: string, catTxid: string, catVout: number) {
    return [eq(bids.network, network), eq(bids.catTxid, catTxid), eq(bids.catVout, catVout)];
  }

  /** The (txid, vout) of PSBT input `i`, or null when the input carries no txid. */
  private inputOutpoint(tx: btc.Transaction, i: number): { txid: string; vout: number } | null {
    const inp = tx.getInput(i);
    if (!inp.txid) return null;
    return { txid: hex.encode(inp.txid), vout: inp.index ?? 0 };
  }

  /** The buyer's coins of a bid: the outpoints of inputs 1..N. */
  private buyerCoins(tx: btc.Transaction): { txid: string; vout: number }[] {
    return Array.from({ length: tx.inputsLength - 1 }, (_, i) => this.inputOutpoint(tx, i + 1)).filter((op) => op !== null);
  }

  /**
   * Every open bid on a given UTXO, the highest first, then the newest, then by
   * id, so the order is the same on every read. The seller's view: "who's
   * offering the most right now".
   */
  async findByOutpoint(network: string, catTxid: string, catVout: number): Promise<BidDto[]> {
    const rows = await this.drizzle.db
      .select(LISTED_BID_COLUMNS)
      .from(bids)
      .where(and(...this.outpointPredicates(network, catTxid, catVout)))
      .orderBy(desc(bids.bidSats), desc(bids.createdAt), asc(bids.id));
    return rows.map((r) => this.rowToDto(r));
  }

  /**
   * The unique-key lookup. Used for read-back post-insert.
   */
  async findByOutpointAndBuyer(
    network: string,
    catTxid: string,
    catVout: number,
    buyerOrdinalsAddress: string,
  ): Promise<BidDto | null> {
    const rows = await this.drizzle.db
      .select()
      .from(bids)
      .where(
        and(
          ...this.outpointPredicates(network, catTxid, catVout),
          eq(bids.buyerOrdinalsAddress, buyerOrdinalsAddress),
        ),
      )
      .limit(1);
    if (rows.length === 0) return null;
    return this.rowToDto(rows[0]);
  }

  /**
   * Paginated feed of all active bids across the whole orderbook,
   * most-recently-posted first. Bounded page size same as asks.
   */
  async findPaginated(itemsPerPage: number, currentPage: number): Promise<PaginatedBidsDto> {
    const offset = paginationOffset(itemsPerPage, currentPage);
    const [rows, [{ total }]] = await Promise.all([
      this.drizzle.db
        .select()
        .from(bids)
        .orderBy(desc(bids.createdAt))
        .limit(itemsPerPage)
        .offset(offset),
      this.drizzle.db.select({ total: count() }).from(bids),
    ]);
    return {
      total,
      currentPage,
      itemsPerPage,
      items: rows.map((r) => this.rowToDto(r)),
    };
  }

  /**
   * Buyer cancel: close the bid keyed by (network, cat_txid, cat_vout,
   * buyer) and archive it as `cancelled`. Returns whether a bid was closed.
   */
  async cancelByOutpointAndBuyer(
    network: string,
    catTxid: string,
    catVout: number,
    buyerOrdinalsAddress: string,
  ): Promise<boolean> {
    return this.archiveWhere(
      and(
        ...this.outpointPredicates(network, catTxid, catVout),
        eq(bids.buyerOrdinalsAddress, buyerOrdinalsAddress),
      ),
      CANCELLED,
    );
  }

  /**
   * The distinct buyer funding txs (inputs 1..N) that electrs reports
   * unconfirmed, each with the outpoints it spends, or null when there is
   * none. A tx electrs cannot read this moment is left out. More than
   * `MAX_TRACKED_PARENTS` outpoints together are refused.
   */
  private async readUnconfirmedFunding(chain: ElectrsClientService, tx: btc.Transaction): Promise<UnconfirmedFunding[] | null> {
    const found: UnconfirmedFunding[] = [];
    const seen = new Set<string>();
    let parentCount = 0;
    for (let i = 1; i < tx.inputsLength; i++) {
      const op = this.inputOutpoint(tx, i);
      if (!op || seen.has(op.txid)) continue;
      seen.add(op.txid);
      const io = await chain.getTxIo(op.txid);
      if (io === 'unknown' || io === 'not-found') {
        this.logger.warn(`bid funding tx ${op.txid} unreadable, its replacement cannot be tracked`);
        continue;
      }
      if (io.confirmation !== null) continue;
      parentCount += io.vin.length;
      if (parentCount > MAX_TRACKED_PARENTS) {
        throw new BadRequestException({
          code: 'funding-too-many-inputs',
          detail: 'The unconfirmed funding has too many inputs. Bid again once it is confirmed.',
        });
      }
      found.push({ txid: op.txid, parents: io.vin.map((v) => ({ txid: v.txid, vout: v.vout })) });
    }
    return found.length > 0 ? found : null;
  }

  /**
   * Archiver close: archive the bid with `closure` iff it is still the row the
   * archiver read (same id AND same PSBT). A re-bid by the same buyer mid-run
   * keeps the id but replaces the PSBT, so the WHERE no longer matches and
   * the fresh bid stays open instead of being closed with a reason that was
   * read for its predecessor. Returns whether a bid was closed.
   */
  async archiveIfUnchanged(id: string, psbtBase64: string, closure: OrderbookClosure): Promise<boolean> {
    return this.archiveWhere(and(eq(bids.id, id), eq(bids.psbtBase64, psbtBase64)), closure);
  }

  /**
   * Move every row matching `where` from `bids` to `bids_archive` in one
   * transaction: lock the rows, copy them with `closure`, then remove them
   * from the open book. Every path that closes a bid goes through here or
   * through `replaceAndStore`, so no bid leaves the open
   * book without an archive row.
   */
  private async archiveWhere(where: SQL | undefined, closure: OrderbookClosure): Promise<boolean> {
    return this.drizzle.db.transaction(async (tx) => {
      const rows = await tx.select().from(bids).where(where).for('update');
      if (rows.length === 0) return false;
      await tx.insert(bidsArchive).values(rows.map((r) => toBidArchiveRow(r, closure)));
      const ids = rows.map((r) => r.id);
      await tx.delete(bidFunding).where(inArray(bidFunding.bidId, ids));
      await tx.delete(bids).where(inArray(bids.id, ids));
      return true;
    });
  }

  /** Settle txids archived in `bids_archive` without a confirming block yet (`SettleConfirmationStore`). */
  async unconfirmedSettleTxids(limit: number): Promise<string[]> {
    const rows = await this.drizzle.db
      .selectDistinct({ txid: bidsArchive.settleTxid })
      .from(bidsArchive)
      .where(and(isNotNull(bidsArchive.settleTxid), isNull(bidsArchive.settleBlockHeight)))
      .limit(limit);
    return rows.flatMap((r) => (r.txid === null ? [] : [r.txid]));
  }

  /** Record the block that confirmed `txid` on every `bids_archive` row naming it. */
  async recordSettleBlock(txid: string, block: { height: number; time: number }): Promise<void> {
    await this.drizzle.db
      .update(bidsArchive)
      .set({ settleBlockHeight: block.height, settleBlockTime: block.time })
      .where(and(eq(bidsArchive.settleTxid, txid), isNull(bidsArchive.settleBlockHeight)));
  }

  /**
   * Row → DTO. `createdAt` becomes an ISO-8601 string.
   */
  private rowToDto(row: ListedBid): BidDto {
    return {
      id: row.id,
      network: row.network,
      catTxid: row.catTxid,
      catVout: row.catVout,
      cats: row.catsOnUtxo,
      headlineCatNumber: row.headlineCatNumber,
      bidSats: row.bidSats,
      buyerOrdinalsAddress: row.buyerOrdinalsAddress,
      buyerPaymentAddress: row.buyerPaymentAddress,
      sellerPaymentAddress: row.sellerPaymentAddress,
      psbtBase64: row.psbtBase64,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

/**
 * A `bids` row plus how it closed, as a `bids_archive` row. The row's version
 * opened at `createdAt`, which every re-bid resets.
 */
function toBidArchiveRow(row: typeof bids.$inferSelect, closure: OrderbookClosure): typeof bidsArchive.$inferInsert {
  const { id, ...rest } = row;
  return {
    ...rest,
    bidId: id,
    openedAt: row.createdAt,
    ...closureColumnValues(closure),
  };
}
