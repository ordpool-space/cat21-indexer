/**
 * @test-kind unit
 * Real:   BidsArchiver, @scure/btc-signer, @scure/base; the stored PSBTs are real bids built and buyer-signed
 *         by the SDK's buildSignedTestBid (ordpool-sdk/testing, fixed test keys)
 * Faked:  Drizzle db -> select().from() returning hand-written rows
 *         OrdClientService.getCatsAtOutput, ElectrsClientService.getTipHeight / getSpendingTx / getTxIo / getPrevout ->
 *         jest.fn() (hand-written; TxIo is the shape getTxIo reduces the captured test/fixtures/esplora answers to)
 *         BidsService.archiveIfUnchanged / unconfirmedSettleTxids / recordSettleBlock -> jest.fn() (a sibling module)
 * Proves: a bid is archived when the seller's cat left the outpoint (`sold` with price and block when the spend is
 *         this PSBT, `spent` otherwise, `cats-drift` for a changed bundle) or the buyer's funding input is spent
 *         (`funding-spent`), or its sums do not add up by the chain's values (`invalid-psbt`), or a funding tx recorded unconfirmed was replaced (`funding-replaced`), each only once
 *         the deciding spend has two confirmations; it stays open on a shallower or
 *         unconfirmed spend, a coin whose value cannot be read, a cat UTXO electrs reports unspent, an unknown funding tx, an unknown tip, an ord or electrs failure, and archive runs
 *         batch without re-entering
 */
import { Logger } from '@nestjs/common';
import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { RawPSBTV0 } from '@scure/btc-signer/psbt';
import { verifyBidCanConfirm, type BidPrevouts } from 'ordpool-sdk/cat21-validation';
import { buildSignedTestBid } from 'ordpool-sdk/testing';

import type { TxIo } from '../sync/electrs-client.service';
import { BidsArchiver, PARENT_LOOKUPS_PER_RUN } from './bids.archiver';

const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';
const BUYER_A = 'bc1p-buyer-a';
const BUYER_B = 'bc1p-buyer-b';

// Buyer funding txids used across scenarios.
const FUND_TXID_LIVE = 'aa'.repeat(32);
const FUND_TXID_SPENT = 'bb'.repeat(32);

/** The PSBT `row()` stores unless a test passes its own; `stubPsbt` replaces it. */
let rowPsbt = '';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'uuid-x',
  network: 'mainnet',
  catTxid: REAL_TXID,
  catVout: 0,
  catsOnUtxo: [42],
  headlineCatNumber: 42,
  bidSats: 21_000,
  buyerOrdinalsAddress: BUYER_A,
  buyerPaymentAddress: 'bc1q-pay',
  sellerPaymentAddress: 'bc1q-seller-pay',
  psbtBase64: rowPsbt,
  unconfirmedFunding: null,
  createdAt: new Date(),
  ...over,
});

function drizzleWithRows(rows: unknown[]) {
  return {
    db: {
      select: jest.fn().mockReturnValue({ from: jest.fn().mockResolvedValue(rows) }),
    },
  };
}

/** What the chain has for the coins of the test bids, by outpoint; `getPrevout` answers from it. */
const chainCoins: BidPrevouts = new Map();

/** `buildSignedTestBid`, its coins on the chain at the values it was signed over. */
function signedBid(opts: Parameters<typeof buildSignedTestBid>[0]) {
  const bid = buildSignedTestBid(opts);
  for (const [outpoint, coin] of bid.prevouts) chainCoins.set(outpoint, coin);
  return bid;
}

/**
 * A real signed bid whose buyer inputs 1..N spend the given funding
 * txids (output `i` of each, so a txid may repeat), stored by every `row()`
 * that follows. Input 0 is the seller's cat UTXO, which the archiver never
 * checks directly: its outpoint is on the row.
 */
function stubPsbt(buyerFundingTxids: string[]): void {
  rowPsbt = signedBid({
    sellerUtxo: { txid: REAL_TXID, vout: 0, value: 546 },
    buyerFunding: buyerFundingTxids.map((txid, i) => ({ txid, vout: i, value: 100_000 })),
  }).base64;
}

const SETTLE_TXID = 'dd'.repeat(32);
const SETTLE_BLOCK = { blockHeight: 900_003, blockTime: 1_795_001_200 };

/** The broadcast of `psbt` as `getTxIo` reports it: exactly its inputs and outputs. */
function ioOf(psbt: string): TxIo {
  const tx = btc.Transaction.fromPSBT(base64.decode(psbt), { allowUnknowInput: true, allowUnknowOutput: true });
  const vin = Array.from({ length: tx.inputsLength }, (_, i) => {
    const inp = tx.getInput(i);
    return { txid: hex.encode(inp.txid ?? new Uint8Array()), vout: inp.index ?? 0, prevoutValue: Number(inp.witnessUtxo?.amount ?? 0n) };
  });
  const vout = Array.from({ length: tx.outputsLength }, (_, i) => {
    const out = tx.getOutput(i);
    return { scriptpubkey: hex.encode(out.script ?? new Uint8Array()), address: null, value: Number(out.amount ?? 0n) };
  });
  return { txid: SETTLE_TXID, vin, vout, confirmation: SETTLE_BLOCK };
}

/** A spend of the cat UTXO that is not any bid's PSBT: a plain move to one output. */
function foreignMove(): TxIo {
  return {
    txid: SETTLE_TXID,
    vin: [{ txid: REAL_TXID, vout: 0, prevoutValue: 546 }],
    vout: [{ scriptpubkey: '5120' + '11'.repeat(32), address: 'bc1p-elsewhere', value: 546 }],
    confirmation: SETTLE_BLOCK,
  };
}

/** The tip at which `SETTLE_BLOCK` has exactly two confirmations (`ORDERBOOK_CLOSE_CONFIRMATIONS`). */
const TIP = SETTLE_BLOCK.blockHeight + 1;

/**
 * How a buyer funding outpoint stands: unspent, spent by a tx with two
 * confirmations, with one, or still in the mempool, or unreadable (an
 * electrs blip, or a funding tx the index does not know).
 */
type FundingStatus = 'unspent' | 'spent' | 'spent-1conf' | 'spent-mempool' | 'unknown';

/** The tx that spent a funding outpoint, one txid per status so `getTxIo` can answer it. */
const FUNDING_SPENDS: Record<'spent' | 'spent-1conf' | 'spent-mempool', TxIo> = {
  spent: { txid: 'e1'.repeat(32), vin: [], vout: [], confirmation: { blockHeight: TIP - 1, blockTime: 1_795_001_000 } },
  'spent-1conf': { txid: 'e2'.repeat(32), vin: [], vout: [], confirmation: { blockHeight: TIP, blockTime: 1_795_001_600 } },
  'spent-mempool': { txid: 'e3'.repeat(32), vin: [], vout: [], confirmation: null },
};

/**
 * A tx spending a parent of a recorded unconfirmed funding tx, by depth: two
 * confirmations, one, or in the mempool. `getTxIo` answers them by txid.
 */
const REPLACEMENTS: Record<'deep' | 'shallow' | 'mempool', TxIo> = {
  deep: { txid: 'f1'.repeat(32), vin: [], vout: [], confirmation: { blockHeight: TIP - 1, blockTime: 1_795_001_000 } },
  shallow: { txid: 'f2'.repeat(32), vin: [], vout: [], confirmation: { blockHeight: TIP, blockTime: 1_795_001_600 } },
  mempool: { txid: 'f3'.repeat(32), vin: [], vout: [], confirmation: null },
};

/** The funding tx `FUND_TXID_LIVE` recorded unconfirmed at bid time, spending these two parents. */
const PARENT_A = { txid: 'a1'.repeat(32), vout: 0 };
const PARENT_B = { txid: 'a2'.repeat(32), vout: 3 };
const UNCONFIRMED_FUNDING = [{ txid: FUND_TXID_LIVE, parents: [PARENT_A, PARENT_B] }];
const key = (p: { txid: string; vout: number }) => `${p.txid}:${p.vout}`;

/**
 * Electrs mock. Buyer funding outpoints (`FUND_TXID_*`) answer from `status`,
 * default 'unspent'; every other outpoint is the cat UTXO, which `catSpend`
 * answers (`getSpendingTx` + `getTxIo`), by default a foreign move with two
 * confirmations at `tip`.
 */
function createElectrsMock(
  status: Record<string, FundingStatus> = {},
  catSpend: { spending: unknown; io?: TxIo | 'unknown' } = { spending: { spent: true, txid: SETTLE_TXID }, io: foreignMove() },
  tip: number | 'unknown' = TIP,
  parentSpends: Record<string, { spent: true; txid: string } | { spent: false } | 'unknown'> = {},
) {
  const getPrevout = jest.fn().mockImplementation((txid: string, vout: number) => Promise.resolve(chainCoins.get(`${txid}:${vout}`) ?? 'not-found'));
  const isFunding = (txid: string) => txid === FUND_TXID_LIVE || txid === FUND_TXID_SPENT;
  return {
    getTipHeight: jest.fn().mockResolvedValue(tip),
    getPrevout,
    readingEachTxOnce: () => ({ getPrevout }),
    getSpendingTx: jest.fn().mockImplementation((txid: string, vout: number) => {
      const parent = parentSpends[`${txid}:${vout}`];
      if (parent !== undefined) return Promise.resolve(parent);
      if (!isFunding(txid)) return Promise.resolve(catSpend.spending);
      const s = status[txid] ?? 'unspent';
      if (s === 'unknown') return Promise.resolve('unknown');
      if (s === 'unspent') return Promise.resolve({ spent: false });
      return Promise.resolve({ spent: true, txid: FUNDING_SPENDS[s].txid });
    }),
    getTxIo: jest.fn().mockImplementation((txid: string) => {
      const funding = [...Object.values(FUNDING_SPENDS), ...Object.values(REPLACEMENTS)].find((io) => io.txid === txid);
      return Promise.resolve(funding ?? catSpend.io);
    }),
  };
}

/** The outpoints the archiver asked electrs about, in order. */
const spendLookups = (electrs: ReturnType<typeof createElectrsMock>) => electrs.getSpendingTx.mock.calls;

/** BidsService with an empty pending-settle queue and a recording archive. */
function createBidsSvc() {
  return {
    archiveIfUnchanged: jest.fn().mockResolvedValue(true),
    unconfirmedSettleTxids: jest.fn().mockResolvedValue([]),
    recordSettleBlock: jest.fn(),
  };
}

/** `[id, close reason]` of every archive call, in order. */
const archived = (svc: ReturnType<typeof createBidsSvc>) =>
  svc.archiveIfUnchanged.mock.calls.map(([id, , closure]: [string, string, { reason: string }]) => [id, closure.reason]);

describe('BidsArchiver.runArchive — seller-side (cat UTXO drift)', () => {

  beforeEach(() => {
    stubPsbt([FUND_TXID_LIVE]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('is a no-op when the table is empty', async () => {
    const drizzle = drizzleWithRows([]);
    const ord = { getCatsAtOutput: jest.fn() };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(ord.getCatsAtOutput).not.toHaveBeenCalled();
    expect(electrs.getSpendingTx).not.toHaveBeenCalled();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
  });

  it('keeps a bid whose UTXO still carries the signed cats bundle AND all buyer inputs are live', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
    const electrs = createElectrsMock(); // no txid marked spent → all live
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
    // Both checks ran.
    expect(ord.getCatsAtOutput).toHaveBeenCalledTimes(1);
    expect(spendLookups(electrs)).toEqual([[FUND_TXID_LIVE, 0]]);
  });

  it('archives as `spent` with the settle tx and block when the UTXO no longer holds cats after a foreign move (skips buyer-side check)', async () => {
    const drizzle = drizzleWithRows([row()]);
    // `null` is exactly what the SDK's `getCatsAtOutput` returns for cat21-ord's
    // real 200 `{spent:true, indexed:false, sat_ranges:null}` answer on a spent
    // output (the B9 contract): it no longer THROWS there, so the archiver reads it
    // as seller-side stale and closes the bid. The real cat21-ord->SDK->null
    // translation is proven on infra in `bids-archiver-foreign-settle.regtest.spec.ts`.
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(null) };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(electrs.getSpendingTx).toHaveBeenCalledWith(REAL_TXID, 0);
    expect(bidsSvc.archiveIfUnchanged).toHaveBeenCalledWith('uuid-x', rowPsbt, {
      reason: 'spent',
      settleTxid: SETTLE_TXID,
      saleSats: null,
      settleBlock: { height: 900_003, time: 1_795_001_200 },
    });
    // Buyer-side check is short-circuited when seller-side already closed the row.
    expect(spendLookups(electrs)).toEqual([[REAL_TXID, 0]]);
  });

  it('archives as `sold` with the bid as price when the cat UTXO was spent by exactly this PSBT', async () => {
    const drizzle = drizzleWithRows([row({ id: 'bid-sold', bidSats: 21_000 })]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(null) };
    const electrs = createElectrsMock({}, { spending: { spent: true, txid: SETTLE_TXID }, io: ioOf(rowPsbt) });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).toHaveBeenCalledWith('bid-sold', rowPsbt, {
      reason: 'sold',
      settleTxid: SETTLE_TXID,
      saleSats: 21_000,
      settleBlock: { height: 900_003, time: 1_795_001_200 },
    });
  });

  it('archives the accepted bid as `sold` and a competing bid on the same UTXO as `spent`', async () => {
    const acceptedPsbt = rowPsbt;
    stubPsbt([FUND_TXID_SPENT]);
    const competingPsbt = rowPsbt;
    const drizzle = drizzleWithRows([
      row({ id: 'accepted', psbtBase64: acceptedPsbt, buyerOrdinalsAddress: BUYER_A }),
      row({ id: 'competing', psbtBase64: competingPsbt, buyerOrdinalsAddress: BUYER_B }),
    ]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(null) };
    const electrs = createElectrsMock({}, { spending: { spent: true, txid: SETTLE_TXID }, io: ioOf(acceptedPsbt) });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([['accepted', 'sold'], ['competing', 'spent']]);
    // One outpoint, one spend lookup for both bids.
    expect(electrs.getSpendingTx).toHaveBeenCalledTimes(1);
  });

  it.each([['no output', null], ['an output without cats', []]])(
    'leaves the bids open when ord reports %s and electrs reports the UTXO unspent',
    async (_, live) => {
      const drizzle = drizzleWithRows([row()]);
      const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(live) };
      const electrs = createElectrsMock({}, { spending: { spent: false } });
      const bidsSvc = createBidsSvc();
      const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
      await archiver.runArchive();
      expect(electrs.getSpendingTx).toHaveBeenCalledTimes(1);
      expect(archived(bidsSvc)).toEqual([]);
    },
  );

  it('leaves the bids on a spent UTXO open when electrs cannot say how it was spent (retry next tick)', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(null) };
    const electrs = createElectrsMock({}, { spending: 'unknown' });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
  });

  it('leaves the bids on a moved cat UTXO open while the spend is one block deep or unconfirmed', async () => {
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(null) };
    for (const io of [foreignMove(), { ...foreignMove(), confirmation: null }]) {
      const bidsSvc = createBidsSvc();
      // The tip is the settle block itself: one confirmation for foreignMove().
      const electrs = createElectrsMock({}, { spending: { spent: true, txid: SETTLE_TXID }, io }, SETTLE_BLOCK.blockHeight);
      const archiver = new BidsArchiver(drizzleWithRows([row()]) as never, ord as never, electrs as never, bidsSvc as never);
      await archiver.runArchive();
      expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
    }
  });

  it('closes nothing in a run without a tip height (confirmations cannot be counted)', async () => {
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(null) };
    const electrs = createElectrsMock({}, undefined, 'unknown');
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzleWithRows([row()]) as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(ord.getCatsAtOutput).not.toHaveBeenCalled();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
  });

  it('archives as `cats-drift` when the live cats bundle differs from the signed one', async () => {
    const drizzle = drizzleWithRows([row({ catsOnUtxo: [42] })]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42, 99]), getBlockHeight: jest.fn().mockResolvedValue(TIP) };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([['uuid-x', 'cats-drift']]);
    expect(electrs.getSpendingTx).not.toHaveBeenCalled();
  });

  it.each([TIP - 1, TIP + 1, 'unknown'])('leaves the bid open when ord names other cats at height %s and electrs is at another', async (height) => {
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42, 99]), getBlockHeight: jest.fn().mockResolvedValue(height) };
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzleWithRows([row({ catsOnUtxo: [42] })]) as never, ord as never, createElectrsMock() as never, bidsSvc as never);
    await archiver.runArchive();
    expect(ord.getCatsAtOutput).toHaveBeenCalledTimes(1);
    expect(archived(bidsSvc)).toEqual([]);
  });

  it('does NOT close a bid when the ord lookup errors (transient — retry next tick)', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatsAtOutput: jest.fn().mockRejectedValue(new Error('ord flake')) };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
  });
});

describe('BidsArchiver.runArchive — buyer-side (funding UTXO liveness)', () => {

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('archives as `funding-spent` a bid whose buyer funding UTXO has been spent elsewhere', async () => {
    stubPsbt([FUND_TXID_SPENT]);
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) }; // seller-side clean
    const electrs = createElectrsMock({ [FUND_TXID_SPENT]: 'spent' });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).toHaveBeenCalledWith('uuid-x', rowPsbt, {
      reason: 'funding-spent',
      settleTxid: null,
      saleSats: null,
      settleBlock: null,
    });
  });

  it('closes a bid where ANY of multiple buyer funding UTXOs is spent (all-live gate)', async () => {
    // 3 buyer inputs, middle one spent.
    stubPsbt([FUND_TXID_LIVE, FUND_TXID_SPENT, FUND_TXID_LIVE]);
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
    const electrs = createElectrsMock({ [FUND_TXID_SPENT]: 'spent' });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([['uuid-x', 'funding-spent']]);
  });

  it('keeps a bid when all buyer funding UTXOs are still live', async () => {
    stubPsbt([FUND_TXID_LIVE, FUND_TXID_LIVE]);
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
    // Every buyer input is checked, by the outpoint the signed PSBT spends.
    expect(spendLookups(electrs)).toEqual([[FUND_TXID_LIVE, 0], [FUND_TXID_LIVE, 1]]);
  });

  // The family rule "Cat-touching transactions do exactly what ord does": ord checks no lock time on an offer, so a bid's
  // lock time closes nothing.
  it.each([
    ['no lock time', 0],
    ['a height far ahead', 2_000_000],
    ['a moment far ahead', 2_000_000_000],
  ])('keeps a bid with %s while its coins are live', async (_what, lockTime) => {
    const psbtBase64 = signedBid({
      sellerUtxo: { txid: REAL_TXID, vout: 0, value: 546 },
      buyerFunding: [{ txid: FUND_TXID_LIVE, vout: 0, value: 100_000 }],
      lockTime,
    }).base64;
    expect(btc.Transaction.fromPSBT(base64.decode(psbtBase64), { allowUnknownOutputs: true }).lockTime).toBe(lockTime);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzleWithRows([row({ psbtBase64 })]) as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(spendLookups(electrs)).toEqual([[FUND_TXID_LIVE, 0]]);
    expect(archived(bidsSvc)).toEqual([]);
  });

  it('keeps a bid whose funding UTXO is spent only in the mempool or one block deep (closes at two confirmations)', async () => {
    stubPsbt([FUND_TXID_SPENT]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
    for (const status of ['spent-mempool', 'spent-1conf'] as const) {
      const bidsSvc = createBidsSvc();
      const electrs = createElectrsMock({ [FUND_TXID_SPENT]: status });
      const archiver = new BidsArchiver(drizzleWithRows([row()]) as never, ord as never, electrs as never, bidsSvc as never);
      await archiver.runArchive();
      expect([status, bidsSvc.archiveIfUnchanged.mock.calls.length]).toEqual([status, 0]);
    }
  });

  it('keeps a bid whose funding tx the index does not know yet, and archives it once a spend of that input has two confirmations', async () => {
    // Run 1: the funding txid is unknown to the index (rbitcoin answers the
    // outspend with 404, which getSpendingTx reports as 'unknown'). Run 2:
    // the index knows it, and the input has been spent by a tx two blocks deep.
    stubPsbt([FUND_TXID_SPENT]);
    const status: Record<string, FundingStatus> = { [FUND_TXID_SPENT]: 'unknown' };
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
    const electrs = createElectrsMock(status);
    const bidsSvc = createBidsSvc();
    const pruner = new BidsArchiver(drizzleWithRows([row()]) as never, ord as never, electrs as never, bidsSvc as never);

    await pruner.runArchive();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();

    status[FUND_TXID_SPENT] = 'spent';
    await pruner.runArchive();
    expect(archived(bidsSvc)).toEqual([['uuid-x', 'funding-spent']]);
  });

  describe('the sums of a bid, by the values the chain has for its coins', () => {
    const FUNDING = `${FUND_TXID_LIVE}:0`;
    /** The default bid pays out 546 + 21,546 + 40,000 = 62,092 sats and spends a 546 sat cat coin beside this one. */
    const fundedWith = (sats: number) => {
      const bid = signedBid({
        sellerUtxo: { txid: REAL_TXID, vout: 0, value: 546 },
        buyerFunding: [{ txid: FUND_TXID_LIVE, vout: 0, value: sats }],
      });
      return row({ psbtBase64: bid.base64 });
    };
    const setup = (rows: unknown[]) => {
      const electrs = createElectrsMock();
      const bidsSvc = createBidsSvc();
      const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
      const archiver = new BidsArchiver(drizzleWithRows(rows) as never, ord as never, electrs as never, bidsSvc as never);
      return { electrs, bidsSvc, archiver };
    };

    it.each([
      ['covers the outputs and a fee', 65_000, []],
      ['covers the outputs with 1 sat left for the fee', 61_547, [['uuid-x', 'invalid-psbt']]],
      ['falls short of the outputs', 61_000, [['uuid-x', 'invalid-psbt']]],
    ])('a coin that %s', async (_what, sats, closed) => {
      const { bidsSvc, archiver } = setup([fundedWith(sats)]);
      await archiver.runArchive();
      expect(archived(bidsSvc)).toEqual(closed);
    });

    it('goes by the chain, not by what the PSBT says its coin holds', async () => {
      const bid = fundedWith(65_000);
      chainCoins.set(FUNDING, { ...chainCoins.get(FUNDING)!, amountSats: 61_000 });
      const { bidsSvc, archiver } = setup([bid]);
      await archiver.runArchive();
      expect(archived(bidsSvc)).toEqual([['uuid-x', 'invalid-psbt']]);
    });

    it.each(['unknown', 'not-found'])('keeps the bid while the chain answers `%s` for a coin, and asks again on the next run', async (answer) => {
      const { electrs, bidsSvc, archiver } = setup([fundedWith(61_000)]);
      electrs.getPrevout.mockResolvedValueOnce(answer);
      await archiver.runArchive();
      expect(archived(bidsSvc)).toEqual([]);
      await archiver.runArchive();
      expect(archived(bidsSvc)).toEqual([['uuid-x', 'invalid-psbt']]);
    });

    it('reads the coins of a bid that adds up once, and again after a re-bid under the same id', async () => {
      const rows = [fundedWith(65_000)];
      const { electrs, bidsSvc, archiver } = setup(rows);
      await archiver.runArchive();
      await archiver.runArchive();
      expect(electrs.getPrevout.mock.calls).toEqual([[REAL_TXID, 0], [FUND_TXID_LIVE, 0]]);
      rows[0] = fundedWith(61_000);
      await archiver.runArchive();
      expect(electrs.getPrevout).toHaveBeenCalledTimes(4);
      expect(archived(bidsSvc)).toEqual([['uuid-x', 'invalid-psbt']]);
    });

    it('keeps a bid whose size cannot be told, says so, and asks again on the next run', async () => {
      const raw = RawPSBTV0.decode(base64.decode(fundedWith(65_000).psbtBase64));
      const { finalScriptWitness: _witness, partialSig: _sig, tapKeySig: _key, ...unsigned } = raw.inputs[1];
      // A push opcode with nothing behind it: no script, so no size.
      const psbtBase64 = base64.encode(RawPSBTV0.encode({ ...raw, inputs: [raw.inputs[0], { ...unsigned, finalScriptSig: Uint8Array.of(0x4c) }] }));
      expect(verifyBidCanConfirm(base64.decode(psbtBase64), chainCoins)).toMatchObject({ ok: false, reason: 'malformed-bid-psbt' });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const { electrs, bidsSvc, archiver } = setup([row({ psbtBase64 })]);
      await archiver.runArchive();
      await archiver.runArchive();
      const said = warn.mock.calls.map(([line]) => String(line));
      warn.mockRestore();
      expect(archived(bidsSvc)).toEqual([]);
      expect(electrs.getPrevout).toHaveBeenCalledTimes(4);
      expect(said).toEqual(Array(2).fill(expect.stringMatching(/^Archive: sums of bid uuid-x not checked, bid left open \(malformed-bid-psbt: no size/)));
    });

    it('closes a bid that spends the same coin twice', async () => {
      const raw = RawPSBTV0.decode(base64.decode(fundedWith(65_000).psbtBase64));
      const tx = raw.global.unsignedTx!;
      const psbtBase64 = base64.encode(RawPSBTV0.encode({
        ...raw,
        global: { ...raw.global, unsignedTx: { ...tx, inputs: [...tx.inputs, tx.inputs[1]] } },
        inputs: [...raw.inputs, raw.inputs[1]],
      }));
      const { bidsSvc, archiver } = setup([row({ psbtBase64 })]);
      await archiver.runArchive();
      expect(archived(bidsSvc)).toEqual([['uuid-x', 'invalid-psbt']]);
    });

    it('keeps a bid whose buyer coins carry a relative lock', async () => {
      const bid = signedBid({
        sellerUtxo: { txid: REAL_TXID, vout: 0, value: 546 },
        buyerFunding: [{ txid: FUND_TXID_LIVE, vout: 0, value: 100_000 }],
        buyerSequence: 144,
      });
      const { bidsSvc, archiver } = setup([row({ psbtBase64: bid.base64 })]);
      await archiver.runArchive();
      expect(archived(bidsSvc)).toEqual([]);
    });
  });

  it('archives as `invalid-psbt` a bid whose PSBT no longer parses (corrupt row)', async () => {
    // Valid base64, not a PSBT: the bytes a corrupted row would carry.
    const drizzle = drizzleWithRows([row({ psbtBase64: 'AAECAw==' })]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([['uuid-x', 'invalid-psbt']]);
  });

  it('keeps the bid when electrs cannot read a funding outpoint (a blip, or a funding tx the index does not know)', async () => {
    // getSpendingTx answers 'unknown' for an electrs blip and for a txid the
    // index does not know (rbitcoin answers 404 there). Neither is a confirmed
    // spend, so the bid stays and is checked again next run. Seed the funding
    // txid as 'unknown' so this drives that branch, not the all-live path.
    stubPsbt([FUND_TXID_LIVE]);
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue([42]) };
    const electrs = createElectrsMock({ [FUND_TXID_LIVE]: 'unknown' });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    // Mutation check: closing on an 'unknown' outspend would close every bid
    // on a transient outage; this then reds.
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
  });
});

describe('BidsArchiver.runArchive — replaced funding (unconfirmed at bid time)', () => {

  beforeEach(() => {
    stubPsbt([FUND_TXID_LIVE]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const ord = () => ({ getCatsAtOutput: jest.fn().mockResolvedValue([42]) });

  it('archives as `funding-replaced` once another tx spending a funding parent has two confirmations', async () => {
    // FUND_TXID_LIVE was replaced: the index no longer knows it (its outpoint
    // reads 'unknown'), and PARENT_B is spent by the replacement two blocks deep.
    const electrs = createElectrsMock({ [FUND_TXID_LIVE]: 'unknown' }, undefined, TIP, {
      [key(PARENT_A)]: { spent: false },
      [key(PARENT_B)]: { spent: true, txid: REPLACEMENTS.deep.txid },
    });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzleWithRows([row({ unconfirmedFunding: UNCONFIRMED_FUNDING })]) as never, ord() as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).toHaveBeenCalledWith('uuid-x', rowPsbt, {
      reason: 'funding-replaced',
      settleTxid: null,
      saleSats: null,
      settleBlock: null,
    });
  });

  it('keeps the bid while the replacement is one block deep or in the mempool', async () => {
    for (const replacement of [REPLACEMENTS.shallow, REPLACEMENTS.mempool]) {
      const electrs = createElectrsMock({ [FUND_TXID_LIVE]: 'unknown' }, undefined, TIP, {
        [key(PARENT_A)]: { spent: true, txid: replacement.txid },
        [key(PARENT_B)]: { spent: false },
      });
      const bidsSvc = createBidsSvc();
      const archiver = new BidsArchiver(drizzleWithRows([row({ unconfirmedFunding: UNCONFIRMED_FUNDING })]) as never, ord() as never, electrs as never, bidsSvc as never);
      await archiver.runArchive();
      expect([replacement.txid, bidsSvc.archiveIfUnchanged.mock.calls.length]).toEqual([replacement.txid, 0]);
    }
  });

  it('keeps the bid when the parents are spent by the funding tx itself (it confirmed, or is still pending)', async () => {
    const electrs = createElectrsMock({}, undefined, TIP, {
      [key(PARENT_A)]: { spent: true, txid: FUND_TXID_LIVE },
      [key(PARENT_B)]: { spent: true, txid: FUND_TXID_LIVE },
    });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzleWithRows([row({ unconfirmedFunding: UNCONFIRMED_FUNDING })]) as never, ord() as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
    // The funding tx's own spend of a parent is never read as a replacement, and it answers for the other parent too.
    expect(spendLookups(electrs)).toEqual([[FUND_TXID_LIVE, 0], [PARENT_A.txid, PARENT_A.vout]]);
    expect(electrs.getTxIo).not.toHaveBeenCalled();
  });

  it('asks again on every run: funding that stood on one run and is replaced later closes the bid', async () => {
    const parentSpends: Record<string, { spent: true; txid: string } | { spent: false }> = {
      [key(PARENT_A)]: { spent: true, txid: FUND_TXID_LIVE },
      [key(PARENT_B)]: { spent: true, txid: FUND_TXID_LIVE },
    };
    const electrs = createElectrsMock({}, undefined, TIP, parentSpends);
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzleWithRows([row({ unconfirmedFunding: UNCONFIRMED_FUNDING })]) as never, ord() as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([]);

    // The replacement spends PARENT_B only; PARENT_A is free again.
    parentSpends[key(PARENT_A)] = { spent: false };
    parentSpends[key(PARENT_B)] = { spent: true, txid: REPLACEMENTS.deep.txid };
    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([['uuid-x', 'funding-replaced']]);
  });

  it('keeps the bid when a parent outspend cannot be read', async () => {
    const electrs = createElectrsMock({ [FUND_TXID_LIVE]: 'unknown' }, undefined, TIP, {
      [key(PARENT_A)]: 'unknown',
      [key(PARENT_B)]: 'unknown',
    });
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzleWithRows([row({ unconfirmedFunding: UNCONFIRMED_FUNDING })]) as never, ord() as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
  });

  it('reads a parent and its spending tx once for all bids that share them', async () => {
    const electrs = createElectrsMock({ [FUND_TXID_LIVE]: 'unknown' }, undefined, TIP, {
      [key(PARENT_A)]: { spent: true, txid: REPLACEMENTS.shallow.txid },
      [key(PARENT_B)]: { spent: false },
    });
    const bidsSvc = createBidsSvc();
    const rows = ['a', 'b', 'c'].map((id) => row({ id, unconfirmedFunding: UNCONFIRMED_FUNDING }));
    await new BidsArchiver(drizzleWithRows(rows) as never, ord() as never, electrs as never, bidsSvc as never).runArchive();
    expect(spendLookups(electrs)).toEqual([[FUND_TXID_LIVE, 0], [PARENT_A.txid, PARENT_A.vout], [PARENT_B.txid, PARENT_B.vout]]);
    expect(electrs.getTxIo.mock.calls).toEqual([[REPLACEMENTS.shallow.txid]]);
  });

  it('a bid with 100 parents is read on over the next runs, and the bid after it is closed in the first', async () => {
    const many = Array.from({ length: 100 }, (_, vout) => ({ txid: 'a3'.repeat(32), vout }));
    // The replacement of the first bid's funding shows on its last parent only.
    const parentSpends = Object.fromEntries(many.map((p) => [key(p), { spent: false } as { spent: false } | { spent: true; txid: string }]));
    parentSpends[key(many[99])] = { spent: true, txid: REPLACEMENTS.deep.txid };
    parentSpends[key(PARENT_A)] = { spent: true, txid: REPLACEMENTS.deep.txid };
    const electrs = createElectrsMock({ [FUND_TXID_LIVE]: 'unknown' }, undefined, TIP, parentSpends);
    const bidsSvc = createBidsSvc();
    const rows = [
      row({ id: 'many', unconfirmedFunding: [{ txid: FUND_TXID_LIVE, parents: many }] }),
      row({ id: 'normal', unconfirmedFunding: UNCONFIRMED_FUNDING }),
    ];
    const drizzle = drizzleWithRows(rows);
    const archiver = new BidsArchiver(drizzle as never, ord() as never, electrs as never, bidsSvc as never);

    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([['normal', 'funding-replaced']]);
    rows.pop();
    // The first run read the bid's own coin, its share of the many parents and one parent of the other bid.
    expect(spendLookups(electrs)).toHaveLength(1 + PARENT_LOOKUPS_PER_RUN + 1);

    await archiver.runArchive();
    await archiver.runArchive();
    expect(archived(bidsSvc)).toHaveLength(1);
    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([['normal', 'funding-replaced'], ['many', 'funding-replaced']]);
  });

  it('reads no parent for a bid without recorded unconfirmed funding', async () => {
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzleWithRows([row({ unconfirmedFunding: null })]) as never, ord() as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(spendLookups(electrs)).toEqual([[FUND_TXID_LIVE, 0]]);
    expect(bidsSvc.archiveIfUnchanged).not.toHaveBeenCalled();
  });
});

describe('BidsArchiver.runArchive — batching + re-entrancy', () => {

  beforeEach(() => {
    stubPsbt([FUND_TXID_LIVE]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shares ONE ord lookup across multiple bids on the same UTXO', async () => {
    const drizzle = drizzleWithRows([
      row({ id: 'a', buyerOrdinalsAddress: BUYER_A }),
      row({ id: 'b', buyerOrdinalsAddress: BUYER_B }),
    ]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(null) };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(ord.getCatsAtOutput).toHaveBeenCalledTimes(1);
    expect(archived(bidsSvc)).toEqual([['a', 'spent'], ['b', 'spent']]);
  });

  it('processes multiple UTXOs independently — a stale one is closed without hurting the live one', async () => {
    const OTHER_TXID = 'cc'.repeat(32);
    const drizzle = drizzleWithRows([
      row({ id: 'a', catTxid: REAL_TXID }),
      row({ id: 'b', catTxid: OTHER_TXID }),
    ]);
    const ord = {
      getCatsAtOutput: jest.fn()
        .mockResolvedValueOnce([42])   // REAL_TXID — keep (buyer-side check will still run)
        .mockResolvedValueOnce(null),   // OTHER_TXID — close
    };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);
    await archiver.runArchive();
    expect(archived(bidsSvc)).toEqual([['b', 'spent']]);
    expect(electrs.getSpendingTx).toHaveBeenCalledWith(OTHER_TXID, 0);
  });

  it('archives the second bid when archiving the first throws, then fails the run naming the first', async () => {
    const OTHER_TXID = 'cc'.repeat(32);
    const drizzle = drizzleWithRows([
      row({ id: 'bid-fail', catTxid: REAL_TXID }),
      row({ id: 'bid-ok', catTxid: OTHER_TXID }),
    ]);
    const ord = { getCatsAtOutput: jest.fn().mockResolvedValue(null) };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    bidsSvc.archiveIfUnchanged
      .mockRejectedValueOnce(new Error('Lock wait timeout exceeded'))
      .mockResolvedValueOnce(true);
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);

    const run = archiver.runArchive();

    await expect(run).rejects.toBeInstanceOf(AggregateError);
    await expect(run).rejects.toThrow(`Bids archive: 1 row(s) failed: bid bid-fail on ${REAL_TXID}:0`);
    expect(archived(bidsSvc)).toEqual([['bid-fail', 'spent'], ['bid-ok', 'spent']]);
    await expect(bidsSvc.archiveIfUnchanged.mock.results[1].value).resolves.toBe(true);
  });

  it('is re-entrancy safe — a second runArchive call while the first is still active is a no-op', async () => {
    let releaseFirst!: (rows: unknown[]) => void;
    const firstFromPromise = new Promise<unknown[]>((resolve) => { releaseFirst = resolve; });
    const fromMock = jest.fn()
      .mockReturnValueOnce(firstFromPromise)
      .mockReturnValueOnce(Promise.resolve([]));
    const drizzle = { db: { select: jest.fn().mockReturnValue({ from: fromMock }) } };
    const ord = { getCatsAtOutput: jest.fn() };
    const electrs = createElectrsMock();
    const bidsSvc = createBidsSvc();
    const archiver = new BidsArchiver(drizzle as never, ord as never, electrs as never, bidsSvc as never);

    const inflight = archiver.runArchive();
    await archiver.runArchive(); // guarded, no-op
    // The pending-settle pass runs before the select; let the first run reach it.
    await new Promise((r) => setImmediate(r));
    expect(fromMock).toHaveBeenCalledTimes(1);

    releaseFirst([]);
    await inflight;
    await archiver.runArchive();
    expect(fromMock).toHaveBeenCalledTimes(2);
  });
});
