/**
 * @test-kind unit
 * Real:   ListingsArchiver
 * Faked:  Drizzle db -> select().from() returning hand-written rows
 *         OrdClientService, ListingsService, ElectrsClientService -> jest.fn() (hand-written; the
 *         TxIo shape is the one getTxIo reduces the captured test/fixtures/esplora answers to)
 * Proves: a listing is archived when its cat left the signed outpoint, as `sold` with price and block
 *         for a sale to its payTo, `spent` for any other spend, `unknown` when electrs still reports
 *         the outpoint unspent, each spend only once it has two confirmations; it stays open on a
 *         shallower or unconfirmed spend, an unknown tip, an ord failure or an electrs blip
 */
import type { TxIo } from '../sync/electrs-client.service';
import { ListingsArchiver } from './listings.archiver';

const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';
const OTHER_TXID = 'ff'.repeat(32);
const ORD_ADDR = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'uuid-x',
  catNumber: 42,
  network: 'mainnet',
  askSats: 21_000,
  payTo: 'bc1q-somewhere',
  catTxid: REAL_TXID,
  catVout: 0,
  ordinalsAddress: ORD_ADDR,
  signedAt: 1_784_400_000,
  signature: 'sig',
  createdAt: new Date(),
  ...over,
});

const SPEND_TXID = 'dd'.repeat(32);
const CAT_VALUE = 2_500;

/** A spend of the listed outpoint: ord-offer-shaped and paying `payTo` when `sale`, a plain move otherwise. */
function spendOf(r: { catTxid: string; catVout: number; payTo: string }, sale: boolean, price = 30_000): TxIo {
  return {
    txid: SPEND_TXID,
    vin: [{ txid: r.catTxid, vout: r.catVout, prevoutValue: CAT_VALUE }],
    vout: sale
      ? [
          { scriptpubkey: '5120' + '11'.repeat(32), address: 'bc1p-buyer', value: CAT_VALUE },
          { scriptpubkey: '0014' + '22'.repeat(20), address: r.payTo, value: price + CAT_VALUE },
        ]
      : [{ scriptpubkey: '5120' + '11'.repeat(32), address: 'bc1p-elsewhere', value: CAT_VALUE }],
    confirmation: { blockHeight: 900_001, blockTime: 1_795_000_000 },
  };
}

/** The tip at which `spendOf`'s block (900 001) has two confirmations (`ORDERBOOK_CLOSE_CONFIRMATIONS`). */
const TIP = 900_002;

/** electrs answering every outpoint with `spending`, `getTxIo` with `io`, and the tip with `tip`. */
function electrsWith(spending: unknown, io?: TxIo | 'unknown', tip: number | 'unknown' = TIP) {
  return {
    getTipHeight: jest.fn().mockResolvedValue(tip),
    getSpendingTx: jest.fn().mockResolvedValue(spending),
    getTxIo: jest.fn().mockResolvedValue(io),
  };
}

/** ListingsService with an empty pending-settle queue and a recording archive. */
function listingsSvc() {
  return {
    archiveByIdIfUnchanged: jest.fn().mockResolvedValue(true),
    unconfirmedSettleTxids: jest.fn().mockResolvedValue([]),
    recordSettleBlock: jest.fn(),
  };
}

function drizzleWithRows(rows: unknown[]) {
  return {
    db: {
      select: jest.fn().mockReturnValue({ from: jest.fn().mockResolvedValue(rows) }),
    },
  };
}

describe('ListingsArchiver.runArchive', () => {

  it('is a no-op when the table is empty', async () => {
    const drizzle = drizzleWithRows([]);
    const ord = { getCatCurrentLocation: jest.fn() };
    const listings = listingsSvc();
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrsWith('unknown') as never);
    await archiver.runArchive();
    expect(ord.getCatCurrentLocation).not.toHaveBeenCalled();
    expect(listings.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  it('keeps a listing whose current outpoint matches, without asking electrs', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: REAL_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
    };
    const listings = listingsSvc();
    const electrs = electrsWith('unknown');
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrs as never);
    await archiver.runArchive();
    expect(listings.archiveByIdIfUnchanged).not.toHaveBeenCalled();
    expect(electrs.getSpendingTx).not.toHaveBeenCalled();
  });

  it('archives a sold listing (cat moved by a sale to payTo) with settle txid, price and block, guarded by id + signedAt', async () => {
    const r = row({ id: 'uuid-1', signedAt: 111 });
    const drizzle = drizzleWithRows([r]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
    };
    const listings = listingsSvc();
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(r, true, 30_000));
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrs as never);
    await archiver.runArchive();
    expect(electrs.getSpendingTx).toHaveBeenCalledWith(REAL_TXID, 0);
    expect(listings.archiveByIdIfUnchanged).toHaveBeenCalledWith('uuid-1', 111, {
      reason: 'sold',
      settleTxid: SPEND_TXID,
      saleSats: 30_000,
      settleBlock: { height: 900_001, time: 1_795_000_000 },
    });
  });

  it('archives a listing whose vout drifted by a non-sale spend as `spent`, with the spend but no price', async () => {
    const r = row({ id: 'uuid-2', signedAt: 222 });
    const drizzle = drizzleWithRows([r]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: REAL_TXID, vout: 3, ordinalsAddress: ORD_ADDR }),
    };
    const listings = listingsSvc();
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(r, false));
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrs as never);
    await archiver.runArchive();
    expect(listings.archiveByIdIfUnchanged).toHaveBeenCalledWith('uuid-2', 222, {
      reason: 'spent',
      settleTxid: SPEND_TXID,
      saleSats: null,
      settleBlock: { height: 900_001, time: 1_795_000_000 },
    });
  });

  it('archives as `unknown` when ord has no location for the cat but electrs reports the outpoint unspent', async () => {
    const r = row({ id: 'uuid-3', signedAt: 333 });
    const drizzle = drizzleWithRows([r]);
    const ord = { getCatCurrentLocation: jest.fn().mockResolvedValue(null) };
    const listings = listingsSvc();
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrsWith({ spent: false }) as never);
    await archiver.runArchive();
    expect(listings.archiveByIdIfUnchanged).toHaveBeenCalledWith('uuid-3', 333, {
      reason: 'unknown',
      settleTxid: null,
      saleSats: null,
      settleBlock: null,
    });
  });

  it('leaves a moved listing open when electrs cannot say how the outpoint was spent (retry next tick)', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
    };
    const listings = listingsSvc();
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrsWith('unknown') as never);
    await archiver.runArchive();
    expect(listings.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  it('leaves a moved listing open while the spend is one block deep or unconfirmed', async () => {
    const r = row();
    const ord = { getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0 }) };
    for (const io of [spendOf(r, true), { ...spendOf(r, true), confirmation: null }]) {
      const svc = listingsSvc();
      const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, io, 900_001);
      const archiver = new ListingsArchiver(drizzleWithRows([r]) as never, ord as never, svc as never, electrs as never);
      await archiver.runArchive();
      expect(svc.archiveByIdIfUnchanged).not.toHaveBeenCalled();
    }
  });

  it('closes nothing in a run without a tip height (confirmations cannot be counted)', async () => {
    const ord = { getCatCurrentLocation: jest.fn().mockResolvedValue(null) };
    const svc = listingsSvc();
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(row(), false), 'unknown');
    const archiver = new ListingsArchiver(drizzleWithRows([row()]) as never, ord as never, svc as never, electrs as never);
    await archiver.runArchive();
    expect(ord.getCatCurrentLocation).not.toHaveBeenCalled();
    expect(svc.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  it('does NOT close a listing when ord errors (transient — retry next tick)', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatCurrentLocation: jest.fn().mockRejectedValue(new Error('ord flake')) };
    const listings = listingsSvc();
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrsWith('unknown') as never);
    await archiver.runArchive();
    expect(listings.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  it('processes multiple listings independently — ord flake on one does not abort the rest', async () => {
    const c = row({ id: 'uuid-c', catNumber: 3, signedAt: 3_333, catTxid: 'cc'.repeat(32) });
    const drizzle = drizzleWithRows([
      row({ id: 'uuid-a', catNumber: 1, signedAt: 1_111, catTxid: 'aa'.repeat(32) }),
      row({ id: 'uuid-b', catNumber: 2, signedAt: 2_222, catTxid: 'bb'.repeat(32) }),
      c,
    ]);
    const ord = {
      getCatCurrentLocation: jest.fn()
        .mockResolvedValueOnce({ txid: 'aa'.repeat(32), vout: 0, ordinalsAddress: ORD_ADDR }) // keep
        .mockRejectedValueOnce(new Error('flake'))                                              // skip
        .mockResolvedValueOnce({ txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),      // close
    };
    const listings = listingsSvc();
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(c, false));
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrs as never);
    await archiver.runArchive();
    expect(listings.archiveByIdIfUnchanged.mock.calls).toEqual([
      ['uuid-c', 3_333, { reason: 'spent', settleTxid: SPEND_TXID, saleSats: null, settleBlock: { height: 900_001, time: 1_795_000_000 } }],
    ]);
  });

  it('records the block of an archived settle tx that has confirmed since, before checking the open book', async () => {
    const drizzle = drizzleWithRows([]);
    const listings = listingsSvc();
    listings.unconfirmedSettleTxids.mockResolvedValue([SPEND_TXID]);
    const electrs = electrsWith('unknown', spendOf(row(), true));
    const archiver = new ListingsArchiver(drizzle as never, { getCatCurrentLocation: jest.fn() } as never, listings as never, electrs as never);
    await archiver.runArchive();
    expect(listings.recordSettleBlock).toHaveBeenCalledWith(SPEND_TXID, { height: 900_001, time: 1_795_000_000 });
  });

  it('archives the second listing when archiving the first throws, then fails the run naming the first', async () => {
    const first = row({ id: 'uuid-fail', catNumber: 1, signedAt: 1_111, catTxid: 'aa'.repeat(32) });
    const second = row({ id: 'uuid-ok', catNumber: 2, signedAt: 2_222, catTxid: 'bb'.repeat(32) });
    const drizzle = drizzleWithRows([first, second]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
    };
    const listings = listingsSvc();
    listings.archiveByIdIfUnchanged
      .mockRejectedValueOnce(new Error('Incorrect datetime value'))
      .mockResolvedValueOnce(true);
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(second, false));
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrs as never);

    const run = archiver.runArchive();

    await expect(run).rejects.toBeInstanceOf(AggregateError);
    await expect(run).rejects.toThrow('Listings archive: 1 row(s) failed: listing uuid-fail (cat #1)');
    expect(listings.archiveByIdIfUnchanged.mock.calls.map(([id]) => id)).toEqual(['uuid-fail', 'uuid-ok']);
    await expect(listings.archiveByIdIfUnchanged.mock.results[1].value).resolves.toBe(true);
  });

  it('is re-entrancy safe — a second runArchive call while the first is still active is a no-op', async () => {
    // Make the first select block until we release it, so the two runArchive
    // calls truly overlap.
    let releaseFirst!: (rows: unknown[]) => void;
    const firstFromPromise = new Promise<unknown[]>((resolve) => { releaseFirst = resolve; });
    const fromMock = jest.fn()
      .mockReturnValueOnce(firstFromPromise) // first call blocks
      .mockReturnValueOnce(Promise.resolve([])); // would-be second (should never fire)
    const drizzle = { db: { select: jest.fn().mockReturnValue({ from: fromMock }) } };
    const ord = { getCatCurrentLocation: jest.fn() };
    const listings = listingsSvc();
    const archiver = new ListingsArchiver(drizzle as never, ord as never, listings as never, electrsWith('unknown') as never);

    const inflight = archiver.runArchive();
    // Second tick fires while `inflight` is still running; guard should skip.
    await archiver.runArchive();
    // The pending-settle pass runs before the select; let the first run reach it.
    await new Promise((r) => setImmediate(r));
    expect(fromMock).toHaveBeenCalledTimes(1);

    releaseFirst([]);
    await inflight;
    // After the first run completes the guard clears and a subsequent
    // run can start again.
    await archiver.runArchive();
    expect(fromMock).toHaveBeenCalledTimes(2);
  });
});
