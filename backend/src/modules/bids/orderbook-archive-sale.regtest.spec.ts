import { execFileSync } from 'node:child_process';

import type { ConfigService } from '@nestjs/config';
import { and, eq } from 'drizzle-orm';
import { stackPort, stackUrl } from 'ordpool-sdk/e2e/stack';

import { ListingsArchiver } from '../listings/listings.archiver';
import { ListingsService } from '../listings/listings.service';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { bids } from '../shared/drizzle/schema/bids';
import { listings } from '../shared/drizzle/schema/listings';
import { bidsArchive, listingsArchive } from '../shared/drizzle/schema/orderbook-archive';
import { ElectrsClientService } from '../sync/electrs-client.service';
import { OrdClientService } from '../sync/ord-client.service';
import { BidsArchiver } from './bids.archiver';
import { BidsService } from './bids.service';

/**
 * REAL integration test — NO MOCK. A cat is SOLD on regtest through a real
 * buyer-signed PSBT, and both archivers archive the sale. Runs against a live
 * regtest bitcoind, electrs, cat21-ord and MariaDB (the consumer-environment
 * stack this lane boots), never the pure-unit `npm test`.
 *
 * ## LOAD-BEARING: the orderbook archive's only proof of a sale. Do not delete it.
 *
 * The unit specs feed the settlement matchers (`spendSettlesBid`,
 * `listingSaleSats`) hand-built `TxIo` values. Only here does a real broadcast,
 * read back through electrs, meet them: bitcoind's PSBT serialisation, the
 * seller's finalisation and electrs' `/tx` answer all have to agree with what
 * the matchers compare, or a real sale archives as `spent` without a price.
 *
 * ## What it proves
 *
 * 1. A buyer posts a bid: a PSBT in ord's offer layout (input 0 the cat,
 *    input 1 the buyer's funding; output 0 the cat to the buyer at its own
 *    value, output 1 the price plus that value to the seller, output 2 the
 *    buyer's change), signed by the buyer's wallet on input 1 with
 *    SIGHASH_ALL. The seller also has a listing on the same cat.
 * 2. The seller signs input 0 and broadcasts; the block confirms it.
 * 3. After both archivers run, the open book no longer holds either row, and
 *    the read endpoints' service methods return nothing for the cat.
 * 4. `bids_archive` holds the bid as `sold` with the settle txid, the bid as
 *    price, and the block height and block time bitcoind reports;
 *    `listings_archive` holds the listing as `sold` with the price read off
 *    the settle tx (output 1 minus the cat value).
 *
 * Mutation check: make `spendSettlesBid` return false, and the bid archives as
 * `spent` with no price (red); make `listingSaleSats` return null, and the
 * listing does (red).
 */

const CAT_SATS = 2_500; // a non-546 size, so the price derivation is not anchored on dust
const PRICE_SATS = 40_000;
const MINT_FEE_SATS = 5_000;
const SETTLE_FEE_SATS = 5_000;
const BUYER_FUNDING_SATS = 1_000_000;
const WALLET = process.env.REGTEST_WALLET || 'ordpool-e2e';
const BITCOIND = process.env.REGTEST_BITCOIND_CONTAINER;
const NETWORK = 'regtest';

/** `bitcoin-cli` inside the stack's bitcoind container, as the lane's bash does. */
function bcli(...args: string[]): string {
  if (!BITCOIND) throw new Error('REGTEST_BITCOIND_CONTAINER is not set; run inside the regtest lane');
  return execFileSync(
    'docker',
    ['exec', BITCOIND, 'bitcoin-cli', '-regtest', '-rpcuser=ordpool', '-rpcpassword=ordpool', ...args],
    { encoding: 'utf8' },
  ).trim();
}
function bcliJson<T>(...args: string[]): T {
  return JSON.parse(bcli(...args)) as T;
}

/** Exact sats → BTC decimal string, no float round-trip (546 → "0.00000546"). */
function satsToBtc(sats: number): string {
  const s = String(sats).padStart(9, '0');
  return `${s.slice(0, -8)}.${s.slice(-8)}`;
}

interface Unspent { txid: string; vout: number; amount: number }

function mine(blocks = 1): void {
  const addr = bcli(`-rpcwallet=${WALLET}`, 'getnewaddress');
  bcli('generatetoaddress', String(blocks), addr);
}

/** Mine one more block and wait until electrs reports it as its tip, so a spend one block deep reaches `ORDERBOOK_CLOSE_CONFIRMATIONS`. */
async function mineSecondConfirmation(electrs: { getTipHeight(): Promise<number | 'unknown'> }): Promise<void> {
  mine(1);
  const height = Number(bcli('getblockcount'));
  await poll(async () => ((await electrs.getTipHeight()) === height ? height : null), `electrs to reach tip ${height}`);
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function poll<T>(fn: () => Promise<T | null>, label: string, tries = 90, delayMs = 2_000): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    await sleep(delayMs);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

const ORD_API_URL = process.env.ORD_API_URL ?? stackUrl('ord');
const ELECTRS_API_URL = process.env.ELECTRS_API_URL ?? stackUrl('electrs');
const DATABASE_URL = process.env.DATABASE_URL ?? `mysql://cat21:cat21@127.0.0.1:${stackPort('mariadb')}/cat21`;

function configStub(value: string): ConfigService {
  // `get` answers nothing: no ELECTRS_SOCKET_PATH, so the electrs client uses HTTP.
  return { getOrThrow: () => value, get: () => undefined } as unknown as ConfigService;
}

describe('Orderbook archive records a real PSBT sale (regtest, no mock)', () => {
  let drizzle: DrizzleService;
  let ordClient: OrdClientService;
  let electrsClient: ElectrsClientService;
  let listingsService: ListingsService;
  let bidsService: BidsService;
  let listingsArchiver: ListingsArchiver;
  let bidsArchiver: BidsArchiver;

  // A wallet of its own per run, so the buyer's coins never mix with the seller's
  // and no earlier run's wallet is reused.
  const buyerWallet = `archive-buyer-${Date.now()}`;
  const buyer = (...args: string[]) => bcli(`-rpcwallet=${buyerWallet}`, ...args);
  const seller = (...args: string[]) => bcli(`-rpcwallet=${WALLET}`, ...args);

  let catNumber: number;
  let mintTxid: string;
  let sellerPayAddr: string;
  let buyerSignedPsbt: string;

  beforeAll(async () => {
    process.env.BACKEND_NETWORK = NETWORK;

    drizzle = new DrizzleService(configStub(DATABASE_URL));
    await drizzle.onModuleInit(); // applies migrations, incl. the archive tables
    ordClient = new OrdClientService(configStub(ORD_API_URL));
    electrsClient = new ElectrsClientService(configStub(ELECTRS_API_URL));
    listingsService = new ListingsService(drizzle, ordClient, electrsClient);
    bidsService = new BidsService(drizzle, ordClient, electrsClient);
    listingsArchiver = new ListingsArchiver(drizzle, ordClient, listingsService, electrsClient);
    bidsArchiver = new BidsArchiver(drizzle, ordClient, electrsClient, bidsService);

    // --- The seller's cat: a locktime=21 mint to a seller-wallet address ---
    const funding = bcliJson<Unspent[]>(`-rpcwallet=${WALLET}`, 'listunspent', '1')
      .find((u) => Math.round(u.amount * 1e8) >= 1_000_000);
    if (!funding) throw new Error(`no confirmed UTXO >= 1_000_000 sats in wallet ${WALLET}`);
    const catAddr = seller('getnewaddress', '', 'bech32');
    const mintChangeAddr = seller('getnewaddress', '', 'bech32');
    const mintChangeSats = Math.round(funding.amount * 1e8) - CAT_SATS - MINT_FEE_SATS;
    const mintRaw = bcli(
      'createrawtransaction',
      JSON.stringify([{ txid: funding.txid, vout: funding.vout }]),
      `[{"${catAddr}":${satsToBtc(CAT_SATS)}},{"${mintChangeAddr}":${satsToBtc(mintChangeSats)}}]`,
      '21',
    );
    mintTxid = bcli('sendrawtransaction', bcliJson<{ hex: string }>(`-rpcwallet=${WALLET}`, 'signrawtransactionwithwallet', mintRaw).hex);

    // --- The buyer: a fresh wallet funded from the seeding wallet ---
    bcli('-named', 'createwallet', `wallet_name=${buyerWallet}`);
    const buyerFundAddr = buyer('getnewaddress', '', 'bech32');
    seller('sendtoaddress', buyerFundAddr, satsToBtc(BUYER_FUNDING_SATS));
    mine(1);

    const cat = await poll(() => ordClient.getCat(`${mintTxid}i0`), `cat21-ord to index mint ${mintTxid}`);
    catNumber = cat.number;

    // --- The seller lists the cat; payTo is the seller's payment address ---
    sellerPayAddr = seller('getnewaddress', '', 'bech32');
    await drizzle.db.insert(listings).values({
      network: NETWORK,
      catNumber,
      catsOnUtxo: [catNumber],
      headlineCatNumber: catNumber,
      askSats: PRICE_SATS,
      payTo: sellerPayAddr,
      catTxid: mintTxid,
      catVout: 0,
      ordinalsAddress: catAddr,
      signedAt: Math.floor(Date.now() / 1000),
      signature: '',
    });

    // --- The buyer bids: ord's offer layout, buyer signs input 1 (SIGHASH_ALL) ---
    const buyerUtxo = bcliJson<Unspent[]>(`-rpcwallet=${buyerWallet}`, 'listunspent', '1')[0];
    const buyerCatAddr = buyer('getnewaddress', '', 'bech32');
    const buyerChangeAddr = buyer('getnewaddress', '', 'bech32');
    const buyerChangeSats = BUYER_FUNDING_SATS - PRICE_SATS - CAT_SATS - SETTLE_FEE_SATS;
    const unsigned = bcli(
      'createpsbt',
      JSON.stringify([
        { txid: mintTxid, vout: 0, sequence: 0xfffffffd },
        { txid: buyerUtxo.txid, vout: buyerUtxo.vout, sequence: 0xfffffffd },
      ]),
      `[{"${buyerCatAddr}":${satsToBtc(CAT_SATS)}},` +
        `{"${sellerPayAddr}":${satsToBtc(PRICE_SATS + CAT_SATS)}},` +
        `{"${buyerChangeAddr}":${satsToBtc(buyerChangeSats)}}]`,
      '21',
    );
    const buyerSigned = bcliJson<{ psbt: string; complete: boolean }>(
      `-rpcwallet=${buyerWallet}`, 'walletprocesspsbt', unsigned, 'true', 'ALL',
    );
    // Input 0 is the seller's: the buyer cannot complete the tx alone.
    expect(buyerSigned.complete).toBe(false);
    buyerSignedPsbt = buyerSigned.psbt;

    await drizzle.db.insert(bids).values({
      network: NETWORK,
      catTxid: mintTxid,
      catVout: 0,
      catsOnUtxo: [catNumber],
      headlineCatNumber: catNumber,
      bidSats: PRICE_SATS,
      buyerOrdinalsAddress: buyerCatAddr,
      buyerPaymentAddress: buyerChangeAddr,
      sellerPaymentAddress: sellerPayAddr,
      psbtBase64: buyerSignedPsbt,
    });
  }, 300_000);

  afterAll(async () => {
    if (drizzle?.db && mintTxid) {
      const at = (t: typeof listings | typeof bids | typeof listingsArchive | typeof bidsArchive) =>
        and(eq(t.catTxid, mintTxid), eq(t.catVout, 0));
      await drizzle.db.delete(listings).where(at(listings));
      await drizzle.db.delete(bids).where(at(bids));
      await drizzle.db.delete(listingsArchive).where(at(listingsArchive));
      await drizzle.db.delete(bidsArchive).where(at(bidsArchive));
    }
    await drizzle?.onModuleDestroy();
  });

  it('archives the accepted bid and the listing as `sold` with settle txid, price and the confirming block', async () => {
    // --- The seller accepts: signs input 0 and broadcasts ---
    const sellerSigned = bcliJson<{ psbt: string; complete: boolean }>(
      `-rpcwallet=${WALLET}`, 'walletprocesspsbt', buyerSignedPsbt, 'true', 'ALL',
    );
    expect(sellerSigned.complete).toBe(true);
    const settleHex = bcliJson<{ hex: string; complete: boolean }>('finalizepsbt', sellerSigned.psbt).hex;
    const settleTxid = bcli('sendrawtransaction', settleHex);
    mine(1);
    const block = bcliJson<{ height: number; time: number }>(
      'getblock', bcliJson<{ blockhash: string }>('getrawtransaction', settleTxid, 'true').blockhash,
    );

    // cat21-ord tracks the cat to the buyer, electrs has the block.
    await poll(async () => {
      const loc = await ordClient.getCatCurrentLocation(catNumber);
      return loc && loc.txid === settleTxid ? loc : null;
    }, `cat21-ord to track cat #${catNumber} to the settle tx`);
    await poll(async () => {
      const io = await electrsClient.getTxIo(settleTxid);
      return typeof io === 'object' && io.confirmation ? io : null;
    }, `electrs to report ${settleTxid} confirmed`);

    // One confirmation is not enough to close: a one-block reorg could undo it.
    await listingsArchiver.runArchive();
    await bidsArchiver.runArchive();
    expect(await listingsService.findByCatNumber(catNumber)).not.toBeNull();
    expect(await bidsService.findByOutpoint(NETWORK, mintTxid, 0)).toHaveLength(1);

    await mineSecondConfirmation(electrsClient);
    await listingsArchiver.runArchive();
    await bidsArchiver.runArchive();

    // --- The open book no longer offers the cat ---
    expect(await listingsService.findByCatNumber(catNumber)).toBeNull();
    expect(await bidsService.findByOutpoint(NETWORK, mintTxid, 0)).toEqual([]);

    // --- The archive holds the sale ---
    const [bidRow, ...moreBids] = await drizzle.db
      .select()
      .from(bidsArchive)
      .where(and(eq(bidsArchive.catTxid, mintTxid), eq(bidsArchive.catVout, 0)));
    expect(moreBids).toHaveLength(0);
    expect(bidRow).toMatchObject({
      headlineCatNumber: catNumber,
      closeReason: 'sold',
      settleTxid,
      saleSats: PRICE_SATS,
      settleBlockHeight: block.height,
      settleBlockTime: block.time,
      psbtBase64: buyerSignedPsbt,
    });

    const [listingRow, ...moreListings] = await drizzle.db
      .select()
      .from(listingsArchive)
      .where(and(eq(listingsArchive.catTxid, mintTxid), eq(listingsArchive.catVout, 0)));
    expect(moreListings).toHaveLength(0);
    expect(listingRow).toMatchObject({
      catNumber,
      askSats: PRICE_SATS,
      payTo: sellerPayAddr,
      closeReason: 'sold',
      settleTxid,
      saleSats: PRICE_SATS,
      settleBlockHeight: block.height,
      settleBlockTime: block.time,
    });
    expect(listingRow.openedAt.getTime()).toBeLessThanOrEqual(listingRow.closedAt.getTime());
  }, 300_000);
});
