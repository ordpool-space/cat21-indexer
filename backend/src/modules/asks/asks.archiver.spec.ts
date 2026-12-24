/**
 * @test-kind unit
 * Real:   AsksArchiver
 * Faked:  Drizzle db -> select().from() returning hand-written rows
 *         OrdClientService, AsksService, ElectrsClientService -> jest.fn() (hand-written; the
 *         TxIo shape is the one getTxIo reduces the captured test/fixtures/esplora answers to)
 * Proves: an ask is archived when its cat left the signed outpoint, as `sold` with price and block
 *         for a sale to its payTo, `spent` for any other spend, each only once it has two
 *         confirmations; it stays open on a shallower or unconfirmed spend, an outpoint electrs reports
 *         unspent, an unknown tip, an ord failure or an electrs blip
 */
import type { TxIo } from '../sync/electrs-client.service';
import { AsksArchiver } from './asks.archiver';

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

/** AsksService with an empty pending-settle queue and a recording archive. */
function asksSvc() {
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

describe('AsksArchiver.runArchive', () => {

  it('is a no-op when the table is empty', async () => {
    const drizzle = drizzleWithRows([]);
    const ord = { getCatCurrentLocation: jest.fn() };
    const asks = asksSvc();
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrsWith('unknown') as never);
    await archiver.runArchive();
    expect(ord.getCatCurrentLocation).not.toHaveBeenCalled();
    expect(asks.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  it('keeps an ask whose current outpoint matches, without asking electrs', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: REAL_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
    };
    const asks = asksSvc();
    const electrs = electrsWith('unknown');
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrs as never);
    await archiver.runArchive();
    expect(asks.archiveByIdIfUnchanged).not.toHaveBeenCalled();
    expect(electrs.getSpendingTx).not.toHaveBeenCalled();
  });

  it('archives a sold ask (cat moved by a sale to payTo) with settle txid, price and block, guarded by id + signedAt', async () => {
    const r = row({ id: 'uuid-1', signedAt: 111 });
    const drizzle = drizzleWithRows([r]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
    };
    const asks = asksSvc();
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(r, true, 30_000));
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrs as never);
    await archiver.runArchive();
    expect(electrs.getSpendingTx).toHaveBeenCalledWith(REAL_TXID, 0);
    expect(asks.archiveByIdIfUnchanged).toHaveBeenCalledWith('uuid-1', 111, {
      reason: 'sold',
      settleTxid: SPEND_TXID,
      saleSats: 30_000,
      settleBlock: { height: 900_001, time: 1_795_000_000 },
    });
  });

  it('archives an ask whose vout drifted by a non-sale spend as `spent`, with the spend but no price', async () => {
    const r = row({ id: 'uuid-2', signedAt: 222 });
    const drizzle = drizzleWithRows([r]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: REAL_TXID, vout: 3, ordinalsAddress: ORD_ADDR }),
    };
    const asks = asksSvc();
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(r, false));
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrs as never);
    await archiver.runArchive();
    expect(asks.archiveByIdIfUnchanged).toHaveBeenCalledWith('uuid-2', 222, {
      reason: 'spent',
      settleTxid: SPEND_TXID,
      saleSats: null,
      settleBlock: { height: 900_001, time: 1_795_000_000 },
    });
  });

  it('leaves the ask open when ord has no location for the cat but electrs reports the outpoint unspent', async () => {
    const r = row({ id: 'uuid-3', signedAt: 333 });
    const drizzle = drizzleWithRows([r]);
    const ord = { getCatCurrentLocation: jest.fn().mockResolvedValue(null), getBlockHeight: jest.fn().mockResolvedValue(TIP), getCatsAtOutput: jest.fn().mockResolvedValue([]) };
    const asks = asksSvc();
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrsWith({ spent: false }) as never);
    await archiver.runArchive();
    expect(asks.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  describe('ord has the cat elsewhere while its outpoint is unspent', () => {
    const run = async (live: number[] | null | Error, ordHeight: number | 'unknown') => {
      const r = row({ id: 'uuid-3', signedAt: 333, catsOnUtxo: [42] });
      const ord = {
        getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
        getBlockHeight: jest.fn().mockResolvedValue(ordHeight),
        getCatsAtOutput: jest.fn(async () => { if (live instanceof Error) throw live; return live; }),
      };
      const svc = asksSvc();
      const archiver = new AsksArchiver(drizzleWithRows([r]) as never, ord as never, svc as never, electrsWith({ spent: false }) as never);
      await archiver.runArchive().catch(() => {});
      return svc.archiveByIdIfUnchanged.mock.calls;
    };

    it.each([[[43]], [[42, 43]]])('ord names the cats %j on it, at electrs\' height: closes as cats-drift', async (live) => {
      const calls = await run(live, TIP);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual(expect.arrayContaining(['uuid-3', 333, expect.objectContaining({ reason: 'cats-drift' })]));
    });

    it.each<[string, number[] | null | Error, number | 'unknown']>([
      ['ord is one block behind electrs', [43], TIP - 1],
      ['ord is one block ahead of electrs', [43], TIP + 1],
      ['ord names no height', [43], 'unknown'],
      ['ord names no cats on it', [], TIP],
      ['ord does not know the outpoint', null, TIP],
      ['ord does not answer', new Error('timeout'), TIP],
      ['ord names the same cats on it', [42], TIP],
    ])('%s: the ask stays open', async (_name, live, ordHeight) => {
      expect(await run(live, ordHeight)).toEqual([]);
    });
  });

  it('leaves a moved ask open when electrs cannot say how the outpoint was spent (retry next tick)', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
    };
    const asks = asksSvc();
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrsWith('unknown') as never);
    await archiver.runArchive();
    expect(asks.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  it('leaves a moved ask open while the spend is one block deep or unconfirmed', async () => {
    const r = row();
    const ord = { getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0 }) };
    for (const io of [spendOf(r, true), { ...spendOf(r, true), confirmation: null }]) {
      const svc = asksSvc();
      const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, io, 900_001);
      const archiver = new AsksArchiver(drizzleWithRows([r]) as never, ord as never, svc as never, electrs as never);
      await archiver.runArchive();
      expect(svc.archiveByIdIfUnchanged).not.toHaveBeenCalled();
    }
  });

  it('closes nothing in a run without a tip height (confirmations cannot be counted)', async () => {
    const ord = { getCatCurrentLocation: jest.fn().mockResolvedValue(null) };
    const svc = asksSvc();
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(row(), false), 'unknown');
    const archiver = new AsksArchiver(drizzleWithRows([row()]) as never, ord as never, svc as never, electrs as never);
    await archiver.runArchive();
    expect(ord.getCatCurrentLocation).not.toHaveBeenCalled();
    expect(svc.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  it('does NOT close an ask when ord errors (transient — retry next tick)', async () => {
    const drizzle = drizzleWithRows([row()]);
    const ord = { getCatCurrentLocation: jest.fn().mockRejectedValue(new Error('ord flake')) };
    const asks = asksSvc();
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrsWith('unknown') as never);
    await archiver.runArchive();
    expect(asks.archiveByIdIfUnchanged).not.toHaveBeenCalled();
  });

  it('processes multiple asks independently — ord flake on one does not abort the rest', async () => {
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
    const asks = asksSvc();
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(c, false));
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrs as never);
    await archiver.runArchive();
    expect(asks.archiveByIdIfUnchanged.mock.calls).toEqual([
      ['uuid-c', 3_333, { reason: 'spent', settleTxid: SPEND_TXID, saleSats: null, settleBlock: { height: 900_001, time: 1_795_000_000 } }],
    ]);
  });

  it('records the block of an archived settle tx that has confirmed since, before checking the open book', async () => {
    const drizzle = drizzleWithRows([]);
    const asks = asksSvc();
    asks.unconfirmedSettleTxids.mockResolvedValue([SPEND_TXID]);
    const electrs = electrsWith('unknown', spendOf(row(), true));
    const archiver = new AsksArchiver(drizzle as never, { getCatCurrentLocation: jest.fn() } as never, asks as never, electrs as never);
    await archiver.runArchive();
    expect(asks.recordSettleBlock).toHaveBeenCalledWith(SPEND_TXID, { height: 900_001, time: 1_795_000_000 });
  });

  it('archives the second ask when archiving the first throws, then fails the run naming the first', async () => {
    const first = row({ id: 'uuid-fail', catNumber: 1, signedAt: 1_111, catTxid: 'aa'.repeat(32) });
    const second = row({ id: 'uuid-ok', catNumber: 2, signedAt: 2_222, catTxid: 'bb'.repeat(32) });
    const drizzle = drizzleWithRows([first, second]);
    const ord = {
      getCatCurrentLocation: jest.fn().mockResolvedValue({ txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR }),
    };
    const asks = asksSvc();
    asks.archiveByIdIfUnchanged
      .mockRejectedValueOnce(new Error('Incorrect datetime value'))
      .mockResolvedValueOnce(true);
    const electrs = electrsWith({ spent: true, txid: SPEND_TXID }, spendOf(second, false));
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrs as never);

    const run = archiver.runArchive();

    await expect(run).rejects.toBeInstanceOf(AggregateError);
    await expect(run).rejects.toThrow('Asks archive: 1 row(s) failed: ask uuid-fail (cat #1)');
    expect(asks.archiveByIdIfUnchanged.mock.calls.map(([id]) => id)).toEqual(['uuid-fail', 'uuid-ok']);
    await expect(asks.archiveByIdIfUnchanged.mock.results[1].value).resolves.toBe(true);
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
    const asks = asksSvc();
    const archiver = new AsksArchiver(drizzle as never, ord as never, asks as never, electrsWith('unknown') as never);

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
