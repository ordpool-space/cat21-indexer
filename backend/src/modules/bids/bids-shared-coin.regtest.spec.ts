/**
 * @test-kind integration
 * Real:   BidsService, DrizzleService with every migration, MariaDB of the regtest stack; bids built and signed by the SDK's
 *         buildSignedTestBid, checked by the SDK's validator and signature check
 * Faked:  ElectrsClientService -> answers the prevouts the test bids were signed over; OrdClientService -> one cat per output.
 *         What both really answer is proved by bids.http.regtest.spec.ts; this spec is about the rows.
 * Proves: a buyer's coin backs one open bid per cat: a newer bid spending it replaces the older one, also when they share only
 *         one of several coins and when both are posted at once; bids one buyer posts at once with different coins leave one; bids on other cats and bids with other coins stay; a bid that
 *         fails a check replaces nothing; the list has a fixed order
 */
import type { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { createConnection } from 'mysql2/promise';
import { stackPort } from 'ordpool-sdk/e2e/stack';
import {
  TEST_BID_BUYER_ORDINALS_ADDRESS,
  TEST_BID_BUYER_PAYMENT_ADDRESS,
  TEST_BID_SELLER_ORDINALS_ADDRESS,
  TEST_BID_SELLER_PAYMENT_ADDRESS,
  TEST_BID_STRANGER_ADDRESS,
  buildSignedTestBid,
} from 'ordpool-sdk/testing';

import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { bidFunding } from '../shared/drizzle/schema/bid-funding';
import { bids } from '../shared/drizzle/schema/bids';
import { bidsArchive } from '../shared/drizzle/schema/orderbook-archive';
import { BidsService } from './bids.service';

// A database of its own: the specs next to this one place bids too.
const DATABASE = 'cat21_bids_shared_coin_spec';
const SERVER_URL = process.env.MARIADB_ROOT_URL ?? `mysql://root:ordpool@127.0.0.1:${stackPort('mariadb')}`;

const ANNA = TEST_BID_BUYER_ORDINALS_ADDRESS;
const BEN = TEST_BID_STRANGER_ADDRESS;
const CLEO = TEST_BID_SELLER_ORDINALS_ADDRESS;
const CAT = 'c1'.repeat(32);
const OTHER_CAT = 'c2'.repeat(32);
const CAT_SATS = 2_500;
const coin = (n: number) => ({ txid: n.toString(16).padStart(64, '0'), vout: n % 3, value: 200_000 });

async function onServer(...statements: string[]): Promise<void> {
  const connection = await createConnection(SERVER_URL);
  try {
    for (const statement of statements) await connection.query(statement);
  } finally {
    await connection.end();
  }
}

describe('a buyer coin backs one open bid per cat (real MariaDB)', () => {
  let drizzle: DrizzleService;
  let service: BidsService;
  const prevouts = new Map<string, { script: Uint8Array; amountSats: number }>();
  const network = process.env.BACKEND_NETWORK;

  /** Posts a bid of `buyer` on `cat`, paid with `coins`. */
  function post(buyer: string, bidSats: number, coins: ReturnType<typeof coin>[], cat = CAT, tamper: (psbt: string) => string = (p) => p) {
    const bid = buildSignedTestBid({
      sellerUtxo: { txid: cat, vout: 0, value: CAT_SATS },
      priceSats: bidSats,
      buyerFunding: coins,
      outputs: [
        { address: buyer, amount: CAT_SATS },
        { address: TEST_BID_SELLER_PAYMENT_ADDRESS, amount: bidSats + CAT_SATS },
        { address: TEST_BID_BUYER_PAYMENT_ADDRESS, amount: 40_000 },
      ],
    });
    bid.prevouts.forEach((prevout, outpoint) => prevouts.set(outpoint, prevout));
    return service.create({
      network: 'mainnet', catTxid: cat, catVout: 0, cats: [7], headlineCatNumber: 7, bidSats,
      buyerOrdinalsAddress: buyer, buyerPaymentAddress: TEST_BID_BUYER_PAYMENT_ADDRESS, sellerPaymentAddress: TEST_BID_SELLER_PAYMENT_ADDRESS,
      psbtBase64: tamper(bid.base64),
    });
  }
  const open = async (cat = CAT) => (await service.findByOutpoint('mainnet', cat, 0)).map((b) => [b.buyerOrdinalsAddress, b.bidSats]);
  const superseded = async () =>
    (await drizzle.db.select().from(bidsArchive).where(eq(bidsArchive.closeReason, 'superseded'))).map((b) => [b.buyerOrdinalsAddress, b.bidSats]);
  /** Every claimed coin belongs to an open bid. */
  const claims = async () => {
    const ids = (await drizzle.db.select().from(bids)).map((b) => b.id);
    const rows = await drizzle.db.select().from(bidFunding);
    expect(rows.filter((r) => !ids.includes(r.bidId))).toEqual([]);
    return rows.map((r) => r.fundingTxid).sort();
  };

  beforeAll(async () => {
    process.env.BACKEND_NETWORK = 'mainnet';
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`, `CREATE DATABASE ${DATABASE}`);
    drizzle = new DrizzleService({ getOrThrow: () => `${SERVER_URL}/${DATABASE}`, get: () => undefined } as unknown as ConfigService);
    await drizzle.onModuleInit();
    const chain = {
      getPrevout: async (txid: string, vout: number) => prevouts.get(`${txid}:${vout}`) ?? 'not-found',
      getOutpointStatus: async () => 'unspent',
      getTxIo: async (txid: string) => ({ txid, vin: [], vout: [], confirmation: { blockHeight: 900_000, blockTime: 1_795_000_000 } }),
    };
    const electrs = { readingEachTxOnce: () => chain };
    service = new BidsService(drizzle, { getCatsAtOutput: async () => [7] } as never, electrs as never);
  });

  afterEach(async () => {
    for (const table of [bidFunding, bids, bidsArchive]) await drizzle.db.delete(table);
  });

  afterAll(async () => {
    await drizzle?.onModuleDestroy();
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`);
    if (network === undefined) delete process.env.BACKEND_NETWORK;
    else process.env.BACKEND_NETWORK = network;
  });

  it('a newer bid with the same coin replaces the older one under another buyer address; a bid with another coin stays', async () => {
    await post(ANNA, 30_000, [coin(1)]);
    await post(CLEO, 25_000, [coin(2)]);
    await post(BEN, 21_000, [coin(1)]);
    expect(await open()).toEqual([[CLEO, 25_000], [BEN, 21_000]]);
    expect(await superseded()).toEqual([[ANNA, 30_000]]);
    expect(await claims()).toEqual([coin(1).txid, coin(2).txid]);
  });

  it('sharing one of several coins is enough, and the replaced bid releases its other coins', async () => {
    await post(ANNA, 30_000, [coin(1), coin(2)]);
    await post(BEN, 31_000, [coin(2), coin(3)]);
    expect(await open()).toEqual([[BEN, 31_000]]);
    expect(await claims()).toEqual([coin(2).txid, coin(3).txid]);
    await post(CLEO, 22_000, [coin(1)]);
    expect(await open()).toEqual([[BEN, 31_000], [CLEO, 22_000]]);
  });

  it('one bid can replace the bids of two other buyers', async () => {
    await post(ANNA, 30_000, [coin(1)]);
    await post(BEN, 31_000, [coin(2)]);
    await post(CLEO, 32_000, [coin(1), coin(2)]);
    expect(await open()).toEqual([[CLEO, 32_000]]);
    expect((await superseded()).sort()).toEqual([[ANNA, 30_000], [BEN, 31_000]].sort());
  });

  it('the same coin may back bids on two cats', async () => {
    await post(ANNA, 30_000, [coin(1)]);
    await post(BEN, 21_000, [coin(1)], OTHER_CAT);
    expect([await open(), await open(OTHER_CAT)]).toEqual([[[ANNA, 30_000]], [[BEN, 21_000]]]);
    expect(await superseded()).toEqual([]);
  });

  it('a buyer raising a bid with another coin keeps the row and releases the first coin', async () => {
    const first = await post(ANNA, 30_000, [coin(1)]);
    const raised = await post(ANNA, 35_000, [coin(2)]);
    expect(raised.id).toBe(first.id);
    expect(await open()).toEqual([[ANNA, 35_000]]);
    expect(await claims()).toEqual([coin(2).txid]);
  });

  it('a bid whose signature does not match replaces nothing', async () => {
    await post(ANNA, 30_000, [coin(1)]);
    const broken = (psbt: string) => {
      // The last bytes of the buyer's signature sit right before its 0x01 sighash byte.
      const bytes = Buffer.from(psbt, 'base64');
      const signature = bytes.indexOf(Buffer.from([0x02, 0x20])) + 10;
      bytes[signature] ^= 0xff;
      return bytes.toString('base64');
    };
    await expect(post(BEN, 40_000, [coin(1)], CAT, broken)).rejects.toMatchObject({ response: { code: 'psbt-signature-invalid' } });
    expect(await open()).toEqual([[ANNA, 30_000]]);
    expect(await superseded()).toEqual([]);
    expect(await claims()).toEqual([coin(1).txid]);
  });

  it('of bids posted at the same moment with the same coin, exactly one stays open and the others are archived', async () => {
    for (let round = 1; round <= 10; round++) {
      const posted = await Promise.all([
        post(ANNA, 30_000 + round, [coin(1), coin(2)]),
        post(BEN, 40_000 + round, [coin(2), coin(1)]),
        post(CLEO, 50_000 + round, [coin(2)]),
      ].map((p) => p.then(() => 'stored', (err: { response?: { code?: string } }) => err.response?.code)));
      // A bid replaced before its own read-back answers `persist-race`; no other failure is possible.
      expect(posted.filter((r) => r !== 'stored' && r !== 'persist-race')).toEqual([]);
      expect(await open()).toHaveLength(1);
      expect(await superseded()).toHaveLength(round * 3 - 1);
      await claims();
    }
  });

  it('of bids one buyer posts at the same moment with different coins, exactly one stays open and the others are archived', async () => {
    for (let round = 1; round <= 10; round++) {
      // A cat without any bid, so no row exists that the posts could wait on.
      const cat = (0xd0 + round).toString(16).repeat(32);
      const archivedBefore = (await superseded()).length;
      const posted = await Promise.all([1, 2, 3].map((n) =>
        post(ANNA, n * 10_000 + round, [coin(n)], cat).then(() => 'stored', (err: { response?: { code?: string } }) => err.response?.code)));
      expect(posted).toEqual(['stored', 'stored', 'stored']);
      const [left, ...more] = await open(cat);
      expect(more).toEqual([]);
      expect((await superseded()).length - archivedBefore).toBe(2);
      // The open bid holds its own coin and nothing else does.
      const held = await drizzle.db.select().from(bidFunding).where(eq(bidFunding.catTxid, cat));
      expect(held.map((h) => h.fundingTxid)).toEqual([coin(Math.floor(Number(left[1]) / 10_000)).txid]);
      await claims();
    }
  });

  it('a withdrawn bid releases its coin', async () => {
    await post(ANNA, 30_000, [coin(1)]);
    expect(await service.cancelByOutpointAndBuyer('mainnet', CAT, 0, ANNA)).toBe(true);
    expect(await claims()).toEqual([]);
  });

  it('lists the highest bids first, then the newest, then by id', async () => {
    const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, second));
    const row = (id: string, bidSats: number, createdAt: Date) => ({
      id, network: 'mainnet', catTxid: CAT, catVout: 0, catsOnUtxo: [7], headlineCatNumber: 7, bidSats, createdAt,
      buyerOrdinalsAddress: id, buyerPaymentAddress: 'p', sellerPaymentAddress: 's', psbtBase64: 'x',
    });
    await drizzle.db.insert(bids).values([
      row('same-b', 5_000, at(1)), row('same-a', 5_000, at(1)), row('newer', 5_000, at(2)), row('highest', 9_000, at(0)),
    ]);
    const listed = await service.findByOutpoint('mainnet', CAT, 0);
    expect(listed.map((b) => b.id)).toEqual(['highest', 'newer', 'same-a', 'same-b']);
  });
});
