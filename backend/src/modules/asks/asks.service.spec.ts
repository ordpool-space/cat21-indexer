/**
 * @test-kind unit
 * Real:   AsksService
 * Faked:  Drizzle db -> chainable jest.fn() query builder (hand-written)
 *         OrdClientService -> jest.fn() (hand-written)
 *         Date.now -> jest.spyOn to a fixed second
 * Proves: create checks the session address, network, headline cat and on-chain outpoint before it upserts and archives the ask it replaces; reads, paging bounds; every close (withdraw, archiver, by cat) archives before it deletes
 */
import { BadRequestException } from '@nestjs/common';

import { SQL } from 'drizzle-orm';
import { MySqlDialect } from 'drizzle-orm/mysql-core';

import { asks } from '../shared/drizzle/schema/asks';
import { asksArchive } from '../shared/drizzle/schema/orderbook-archive';
import { CANCELLED } from '../shared/drizzle/schema/orderbook-closure';
import { AsksService } from './asks.service';

// ---------------------------------------------------------------------------
// The service auth is now the Cat21SessionGuard (headers on the controller).
// This spec verifies the SERVICE-LAYER invariants: network match, session-
// address ↔ dto.ordinalsAddress match, headline membership, cats-bundle
// drift against ord, on-chain owner match, upsert shape.
// ---------------------------------------------------------------------------

// No SDK mock needed: this spec controls no SDK collaborator, and the lean
// `cat21-validation` / `network` subpaths load real under ts-jest via their CJS
// `require` condition (real MAX_ASK_SATS / Network, no wallet graph).

// ---------------------------------------------------------------------------

const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';
const OTHER_TXID = 'ff'.repeat(32);
const ORD_ADDR = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9';
const OTHER_ORD_ADDR = 'bc1p85ra9kv6a48yvk4mq4hx08wxk6t32tdjw9ylahergexkymsc3uwsdrx6sh';
const PAY_ADDR = 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm';

const NOW_S = 1_784_419_200; // fixed clock for anti-replay tests

// Freshly-signed ask DTO shape. `signedAt` = NOW_S so it's inside the
// anti-replay window by default; tests that care shift it explicitly.
const validDto = (over: Partial<Parameters<AsksService['create']>[0]> = {}): Parameters<AsksService['create']>[0] => ({
  catNumber: 42,
  cats: [42],
  network: 'mainnet',
  askSats: 21_000,
  payTo: PAY_ADDR,
  catTxid: REAL_TXID,
  catVout: 0,
  ordinalsAddress: ORD_ADDR,
  ...over,
});

// A persisted-ask row shape matching the v3 drizzle schema. Feed it
// into `limit` mocks to simulate the read-back.
const persistedRow = (over: Record<string, unknown> = {}) => ({
  id: 'uuid-1',
  catNumber: 42,
  catsOnUtxo: [42],
  headlineCatNumber: 42,
  network: 'mainnet',
  askSats: 21_000,
  payTo: PAY_ADDR,
  catTxid: REAL_TXID,
  catVout: 0,
  ordinalsAddress: ORD_ADDR,
  signedAt: NOW_S,
  signature: 'sig',
  createdAt: new Date(NOW_S * 1000),
  ...over,
});

// Simple query-builder mock — every method returns `this` except the
// terminal ones (limit, offset, then Promise). Overrides give the
// terminal shape for a specific test.
function createDrizzleMock(overrides: Record<string, jest.Mock> = {}) {
  const chain: Record<string, jest.Mock> = {
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockResolvedValue([]),
    offset: jest.fn().mockResolvedValue([]),
    insert: jest.fn().mockReturnThis(),
    values: jest.fn().mockReturnThis(),
    onDuplicateKeyUpdate: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockReturnThis(),
    // `SELECT … FOR UPDATE` inside a transaction: the rows locked for archiving.
    for: jest.fn().mockResolvedValue([]),
    ...overrides,
  };
  // The transaction callback receives the same chain, so one mock records
  // statements issued inside and outside the transaction alike.
  chain.transaction = jest.fn((cb: (tx: unknown) => unknown) => cb(chain));
  return { db: chain };
}

/**
 * Ord client mock. Two independent knobs so v3 tests can trip
 * cats-bundle-drift without also breaking the ownership check
 * (and vice versa).
 *
 * - `catsAtOutput` — the array returned by `/output/<outpoint>`
 *   (null = 404 / unknown UTXO, `[]` = UTXO exists but no cats,
 *   `[42]` = matches the signed default).
 * - `location` — the return of `/cat/N` + `/inscription/id` walk.
 * - `throwOnLookup` — toggles a rejected getCatCurrentLocation.
 * - `throwOnCatsAtOutput` — toggles a rejected getCatsAtOutput.
 */
function createOrdMock(opts: {
  catsAtOutput?: number[] | null;
  location?: unknown;
  throwOnLookup?: boolean;
  throwOnCatsAtOutput?: boolean;
} = {}) {
  const {
    catsAtOutput = [42],
    location = { txid: REAL_TXID, vout: 0, ordinalsAddress: ORD_ADDR },
    throwOnLookup = false,
    throwOnCatsAtOutput = false,
  } = opts;
  return {
    getCatsAtOutput: jest.fn().mockImplementation(() => {
      if (throwOnCatsAtOutput) throw new Error('ord /output unreachable');
      return Promise.resolve(catsAtOutput);
    }),
    getCatCurrentLocation: jest.fn().mockImplementation(() => {
      if (throwOnLookup) throw new Error('ord unreachable');
      return Promise.resolve(location);
    }),
  };
}

/**
 * Electrs client mock at the service's IO seam: `getTxIo` answers with the
 * parsed shape of Esplora `/tx/<txid>` (`parseTxIo`). By default output 0 of
 * REAL_TXID pays ORD_ADDR, the seller in `validDto()`.
 * - `tx` — the whole answer: a TxIo, `'not-found'` or `'unknown'`.
 */
function createElectrsMock(opts: { tx?: unknown } = {}) {
  const tx = opts.tx ?? {
    txid: REAL_TXID,
    vin: [],
    vout: [{ scriptpubkey: '5120' + '00'.repeat(32), address: ORD_ADDR, value: 546 }],
    confirmation: { blockHeight: 840_000, blockTime: 1_713_571_767 },
  };
  return { getTxIo: jest.fn().mockResolvedValue(tx) };
}

// ---------------------------------------------------------------------------

describe('AsksService.create — session-address match', () => {

  it('rejects session-address-mismatch when dto.ordinalsAddress differs from the session address', async () => {
    const service = new AsksService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto(), OTHER_ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'session-address-mismatch' }),
    });
  });
});

describe('AsksService.create: an ask names a valid address', () => {
  it.each([
    ['a letter', 'x'],
    ['an empty text', ''],
    ['an address of another network', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'],
    ['an address with one letter changed', 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jln'],
    ['a space after the address', `${PAY_ADDR} `],
    ['an address in upper case', PAY_ADDR.toUpperCase()],
  ])('%s is refused before any lookup', async (_what, payTo) => {
    const ord = createOrdMock();
    const electrs = createElectrsMock();
    const service = new AsksService(createDrizzleMock() as never, ord as never, electrs as never);
    await expect(service.create(validDto({ payTo }), ORD_ADDR)).rejects.toMatchObject({
      status: 400,
      response: { code: 'invalid-pay-to', detail: 'The payment address is not a valid mainnet address.' },
    });
    expect(electrs.getTxIo).not.toHaveBeenCalled();
    expect(ord.getCatsAtOutput).not.toHaveBeenCalled();
  });

  it.each([
    ['P2WPKH', PAY_ADDR],
    ['P2TR', OTHER_ORD_ADDR],
    ['P2SH', '3P14159f73E4gFr7JterCCQh9QjiTjiZrG'],
    ['P2PKH', '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'],
  ])('a %s address passes on to the lookups', async (_what, payTo) => {
    const electrs = createElectrsMock({ tx: 'unknown' });
    const service = new AsksService(createDrizzleMock() as never, createOrdMock() as never, electrs as never);
    await expect(service.create(validDto({ payTo }), ORD_ADDR)).rejects.toMatchObject({ response: { code: 'outpoint-lookup-failed' } });
    expect(electrs.getTxIo).toHaveBeenCalledWith(REAL_TXID);
  });
});

describe('AsksService.create — network + headline pre-checks (v3)', () => {

  it('rejects network-mismatch when the DTO network is not the backend deployment', async () => {
    const service = new AsksService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ network: 'testnet3' }), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'network-mismatch' }),
    });
  });

  it('rejects headline-not-in-bundle when catNumber is not a member of cats', async () => {
    const service = new AsksService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ catNumber: 999, cats: [42, 100] }), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'headline-not-in-bundle' }),
    });
    // Neither verify nor ord fires — cheap pre-check runs first.
  });

  it('accepts a bundle where headline is min(cats) — the canonical case', async () => {
    const ord = createOrdMock({ catsAtOutput: [0, 42, 100] });
    const drizzle = createDrizzleMock({
      limit: jest.fn().mockResolvedValue([persistedRow({ catNumber: 0, catsOnUtxo: [0, 42, 100], headlineCatNumber: 0 })]),
    });
    const service = new AsksService(drizzle as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto({ catNumber: 0, cats: [0, 42, 100] }), ORD_ADDR)).resolves.toBeDefined();
  });

  it('accepts a bundle where headline is a non-minimum member (presentational choice)', async () => {
    const ord = createOrdMock({ catsAtOutput: [0, 42, 100] });
    const drizzle = createDrizzleMock({
      limit: jest.fn().mockResolvedValue([persistedRow({ catsOnUtxo: [0, 42, 100] })]),
    });
    const service = new AsksService(drizzle as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto({ catNumber: 42, cats: [0, 42, 100] }), ORD_ADDR)).resolves.toBeDefined();
  });
});

describe('AsksService.create — on-chain cross-check', () => {

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_S * 1000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects ord-lookup-failed when the /output call throws', async () => {
    const ord = createOrdMock({ throwOnCatsAtOutput: true });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'ord-lookup-failed' }),
    });
    // The headline-owner walk never fires when the /output check already failed.
    expect(ord.getCatCurrentLocation).not.toHaveBeenCalled();
  });

  it('rejects cat-not-found when /output returns null (UTXO unknown / spent)', async () => {
    const ord = createOrdMock({ catsAtOutput: null });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'cat-not-found' }),
    });
  });

  it('rejects cat-not-found when /output returns an empty cats array (UTXO exists, no cats)', async () => {
    const ord = createOrdMock({ catsAtOutput: [] });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'cat-not-found' }),
    });
  });

  it('rejects cats-bundle-drift when the live bundle differs from what was signed (extra cat)', async () => {
    // Signed for [42], UTXO now carries [42, 99] — someone consolidated
    // cat #99 onto the same UTXO between sign and submit.
    const ord = createOrdMock({ catsAtOutput: [42, 99] });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto({ cats: [42] }), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'cats-bundle-drift' }),
    });
  });

  it('rejects cats-bundle-drift when the live bundle differs (missing cat)', async () => {
    // Signed for [0, 42, 100], UTXO now carries [42, 100] — cat #0 split
    // off between sign and submit.
    const ord = createOrdMock({ catsAtOutput: [42, 100] });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto({ catNumber: 42, cats: [0, 42, 100] }), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'cats-bundle-drift' }),
    });
  });

  it('rejects ord-lookup-failed when the /cat lookup throws (after /output passed)', async () => {
    const ord = createOrdMock({ throwOnLookup: true });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'ord-lookup-failed' }),
    });
  });

  it('rejects cat-not-found when the headline-owner lookup returns null', async () => {
    const ord = createOrdMock({ location: null });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'cat-not-found' }),
    });
  });

  it('rejects not-current-owner when the signature is valid but the address does not own the cat right now', async () => {
    const ord = createOrdMock({ location: { txid: REAL_TXID, vout: 0, ordinalsAddress: OTHER_ORD_ADDR } });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'not-current-owner' }),
    });
  });

  it('rejects outpoint-mismatch when the cat has moved since signing', async () => {
    const ord = createOrdMock({
      catsAtOutput: [42], // /output still resolves — attacker's UTXO happens to also carry cat #42
      location: { txid: OTHER_TXID, vout: 0, ordinalsAddress: ORD_ADDR },
    });
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'outpoint-mismatch' }),
    });
  });
});

describe('AsksService.create — the seller holds the UTXO before any ord request', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_S * 1000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const foreignTx = {
    txid: REAL_TXID,
    vin: [],
    vout: [{ scriptpubkey: '5120' + '11'.repeat(32), address: OTHER_ORD_ADDR, value: 546 }],
    confirmation: { blockHeight: 840_000, blockTime: 1_713_571_767 },
  };

  it('a UTXO paying another address is not-current-owner, and ord is never asked (no /output, no /inscription fan-out)', async () => {
    const ord = createOrdMock();
    const electrs = createElectrsMock({ tx: foreignTx });
    const service = new AsksService(createDrizzleMock() as never, ord as never, electrs as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      status: 400,
      response: { code: 'not-current-owner', detail: `${ORD_ADDR} does not hold the UTXO ${REAL_TXID}:0.` },
    });
    expect(electrs.getTxIo.mock.calls).toEqual([[REAL_TXID]]);
    expect([ord.getCatsAtOutput.mock.calls.length, ord.getCatCurrentLocation.mock.calls.length]).toEqual([0, 0]);
  });

  it('an output index past the tx\'s outputs, or a txid electrs does not know, is cat-not-found before ord', async () => {
    for (const tx of [foreignTx, 'not-found']) {
      const ord = createOrdMock();
      const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock({ tx }) as never);
      const dto = tx === 'not-found' ? validDto() : { ...validDto(), catVout: 1 };
      await expect(service.create(dto, ORD_ADDR)).rejects.toMatchObject({
        response: { code: 'cat-not-found', detail: `UTXO ${REAL_TXID}:${dto.catVout} does not exist on chain.` },
      });
      expect(ord.getCatsAtOutput.mock.calls.length).toBe(0);
    }
  });

  it('electrs not answering is outpoint-lookup-failed, and ord is never asked', async () => {
    const ord = createOrdMock();
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock({ tx: 'unknown' }) as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: { code: 'outpoint-lookup-failed', detail: 'The coin could not be checked right now. Please try again in a moment.' },
    });
    expect(ord.getCatsAtOutput.mock.calls.length).toBe(0);
  });

  it('the holder\'s own UTXO goes on to ord: one bundle read for the outpoint', async () => {
    const ord = createOrdMock();
    const service = new AsksService(createDrizzleMock() as never, ord as never, createElectrsMock() as never);
    await service.create(validDto(), ORD_ADDR).catch(() => undefined);
    expect(ord.getCatsAtOutput.mock.calls).toEqual([[REAL_TXID, 0]]);
  });
});

describe('AsksService.create — happy path + upsert', () => {

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_S * 1000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('inserts on ok + on-chain match + within-window and reads back the DTO', async () => {
    const ord = createOrdMock();
    const drizzle = createDrizzleMock({
      limit: jest.fn().mockResolvedValue([persistedRow()]),
    });
    const service = new AsksService(drizzle as never, ord as never, createElectrsMock() as never);

    const result = await service.create(validDto(), ORD_ADDR);
    expect(result).toMatchObject({
      catNumber: 42,
      cats: [42],
      askSats: 21_000,
      payTo: PAY_ADDR,
      catTxid: REAL_TXID,
      catVout: 0,
      ordinalsAddress: ORD_ADDR,
      network: 'mainnet',
    });
    expect(result.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(drizzle.db.insert).toHaveBeenCalled();
    expect(drizzle.db.onDuplicateKeyUpdate).toHaveBeenCalled();
  });

  it('archives the ask a asking again replaces as `superseded`, opened at its signedAt, before the upsert', async () => {
    const replaced = persistedRow({ id: 'uuid-old', askSats: 18_000, signedAt: NOW_S - 600 });
    const values = jest.fn().mockReturnThis();
    const drizzle = createDrizzleMock({
      for: jest.fn().mockResolvedValue([replaced]),
      values,
      limit: jest.fn().mockResolvedValue([persistedRow()]),
    });
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);

    await service.create(validDto(), ORD_ADDR);

    expect(drizzle.db.insert.mock.calls.map(([table]) => table)).toEqual([asksArchive, asks]);
    const { id: _replacedId, ...replacedColumns } = replaced;
    expect(values.mock.calls[0][0]).toEqual([
      {
        ...replacedColumns,
        askId: 'uuid-old',
        openedAt: new Date((NOW_S - 600) * 1000),
        closeReason: 'superseded',
        settleTxid: null,
        saleSats: null,
        settleBlockHeight: null,
        settleBlockTime: null,
      },
    ]);
  });

  it('read-back DTO carries the multi-cat bundle exactly as persisted (v3 UI needs the full array)', async () => {
    const ord = createOrdMock({ catsAtOutput: [0, 42, 100] });
    const drizzle = createDrizzleMock({
      limit: jest.fn().mockResolvedValue([persistedRow({ catNumber: 0, catsOnUtxo: [0, 42, 100], headlineCatNumber: 0 })]),
    });
    const service = new AsksService(drizzle as never, ord as never, createElectrsMock() as never);
    const result = await service.create(validDto({ catNumber: 0, cats: [0, 42, 100] }), ORD_ADDR);
    expect(result.cats).toEqual([0, 42, 100]);
    expect(result.catNumber).toBe(0);
  });

  it('throws persist-race when readback returns nothing (concurrent archive run)', async () => {
    const ord = createOrdMock();
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([]) });
    const service = new AsksService(drizzle as never, ord as never, createElectrsMock() as never);
    await expect(service.create(validDto(), ORD_ADDR)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'persist-race' }),
    });
  });
});

describe('AsksService.findByCatNumber', () => {

  it('returns the DTO (including the cats bundle) when the row exists', async () => {
    const drizzle = createDrizzleMock({
      limit: jest.fn().mockResolvedValue([persistedRow({ catsOnUtxo: [42, 100] })]),
    });
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    const result = await service.findByCatNumber(42);
    expect(result?.catNumber).toBe(42);
    expect(result?.cats).toEqual([42, 100]);
  });

  it('returns null when the row does not exist', async () => {
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([]) });
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.findByCatNumber(999)).toBeNull();
  });
});

describe('AsksService.findByOutpoint (v3 UTXO lookup)', () => {

  it('returns the DTO for the UTXO when it exists', async () => {
    const drizzle = createDrizzleMock({
      limit: jest.fn().mockResolvedValue([persistedRow()]),
    });
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    const result = await service.findByOutpoint('mainnet', REAL_TXID, 0);
    expect(result?.catNumber).toBe(42);
  });

  it('returns null when no ask pins this UTXO', async () => {
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([]) });
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.findByOutpoint('mainnet', OTHER_TXID, 0)).toBeNull();
  });
});

describe('AsksService.findPaginated — bounds', () => {

  const service = () => new AsksService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);

  it('rejects itemsPerPage=0', async () => {
    await expect(service().findPaginated(0, 1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects itemsPerPage>100', async () => {
    await expect(service().findPaginated(101, 1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects currentPage=0', async () => {
    await expect(service().findPaginated(25, 0)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects non-integer itemsPerPage', async () => {
    await expect(service().findPaginated(2.5, 1)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('AsksService.archiveByCatNumber', () => {
  it('moves the cat\'s ask into the archive with the given closure and removes it from the open book', async () => {
    const open = persistedRow({ id: 'row-7' });
    const values = jest.fn().mockReturnThis();
    const deleteWhere = jest.fn().mockResolvedValue(undefined);
    const drizzle = createDrizzleMock({
      for: jest.fn().mockResolvedValue([open]),
      values,
      delete: jest.fn().mockReturnValue({ where: deleteWhere }),
    });
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    const closure = { reason: 'spent' as const, settleTxid: OTHER_TXID, saleSats: null, settleBlock: { height: 900_000, time: 1_795_000_000 } };

    expect(await service.archiveByCatNumber(42, closure)).toBe(true);

    expect(drizzle.db.insert).toHaveBeenCalledWith(asksArchive);
    expect(values.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        askId: 'row-7',
        closeReason: 'spent',
        settleTxid: OTHER_TXID,
        saleSats: null,
        settleBlockHeight: 900_000,
        settleBlockTime: 1_795_000_000,
      }),
    ]);
    expect(drizzle.db.delete).toHaveBeenCalledWith(asks);
    const { params } = new MySqlDialect().sqlToQuery(deleteWhere.mock.calls[0][0] as SQL);
    expect(params).toEqual(['row-7']);
  });

  it('archives and deletes nothing when no ask matches', async () => {
    const drizzle = createDrizzleMock();
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.archiveByCatNumber(42, CANCELLED)).toBe(false);
    expect(drizzle.db.insert).not.toHaveBeenCalled();
    expect(drizzle.db.delete).not.toHaveBeenCalled();
  });
});

// findPaginated happy-path two-query mock (rows terminal = .offset(); count
// terminal = select({total}).from()), keyed on whether select got an arg.
function paginatedDrizzle(rows: unknown[], total: number) {
  const offset = jest.fn().mockResolvedValue(rows);
  const rowsChain: Record<string, jest.Mock> = {
    from: jest.fn(() => rowsChain as unknown as jest.Mock),
    orderBy: jest.fn(() => rowsChain as unknown as jest.Mock),
    limit: jest.fn(() => rowsChain as unknown as jest.Mock),
    offset,
  };
  const countChain = { from: jest.fn().mockResolvedValue([{ total }]) };
  return { db: { select: jest.fn((arg?: unknown) => (arg === undefined ? rowsChain : countChain)) }, offset };
}

describe('AsksService.findPaginated — happy path', () => {
  it('maps rows to DTOs, passes through total, applies (page-1)*perPage offset', async () => {
    const rows = [persistedRow({ id: 'p1', catNumber: 7 }), persistedRow({ id: 'p2', catNumber: 8 })];
    const mock = paginatedDrizzle(rows, 33);
    const service = new AsksService(mock as never, createOrdMock() as never, createElectrsMock() as never);

    const res = await service.findPaginated(25, 2);

    expect(res).toMatchObject({ total: 33, currentPage: 2, itemsPerPage: 25 });
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ catNumber: 7 });
    expect(mock.offset).toHaveBeenCalledWith(25);
  });
});

describe('AsksService.cancelByCatNumberIfOwnedBy (ownership-scoped withdraw)', () => {
  /** Answers the id read with `own`; the lock then reads through the same chain. */
  const ownedIds = (own: { id: string }[]) => {
    const where = jest.fn().mockResolvedValueOnce(own);
    return where;
  };

  it('returns false and archives nothing when the caller has no open ask for the cat', async () => {
    const drizzle = createDrizzleMock({ where: ownedIds([]) });
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.cancelByCatNumberIfOwnedBy(42, ORD_ADDR)).toBe(false);
    expect(drizzle.db.transaction).not.toHaveBeenCalled();
  });

  it('looks only for asks of the session owner, so an ask of a different address is never found', async () => {
    const where = ownedIds([]);
    const drizzle = createDrizzleMock({ where });
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.cancelByCatNumberIfOwnedBy(42, ORD_ADDR)).toBe(false);
    // the security guarantee: a valid session for the wrong address closes nothing
    const { sql, params } = new MySqlDialect().sqlToQuery(where.mock.calls[0][0] as SQL);
    expect(sql).toBe('(`asks`.`cat_number` = ? and `asks`.`ordinals_address` = ?)');
    expect(params).toEqual([42, ORD_ADDR]);
    expect(drizzle.db.transaction).not.toHaveBeenCalled();
    expect(drizzle.db.delete).not.toHaveBeenCalled();
  });

  it('archives the owner\'s ask as `cancelled`, locked by row id AND owner, and returns true', async () => {
    const lockWhere = ownedIds([{ id: 'row-1' }]).mockReturnThis();
    const values = jest.fn().mockReturnThis();
    const drizzle = createDrizzleMock({
      for: jest.fn().mockResolvedValue([persistedRow({ id: 'row-1' })]),
      values,
      delete: jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) }),
    });
    drizzle.db.where = lockWhere;
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);

    expect(await service.cancelByCatNumberIfOwnedBy(42, ORD_ADDR)).toBe(true);

    // The lock is scoped by BOTH the id and the session owner, so a row that
    // changed hands between the read and the lock is not withdrawn.
    const lockParams = lockWhere.mock.calls.map(([w]) => new MySqlDialect().sqlToQuery(w as SQL).params);
    expect(lockParams).toContainEqual(['row-1', ORD_ADDR]);
    expect(values.mock.calls[0][0]).toEqual([expect.objectContaining({ askId: 'row-1', closeReason: 'cancelled' })]);
    expect(drizzle.db.delete).toHaveBeenCalledWith(asks);
  });
});

describe('AsksService.archiveByIdIfUnchanged (archiver close)', () => {
  it('locks the row by both id AND signedAt before archiving it', async () => {
    const lockWhere = jest.fn().mockReturnThis();
    const drizzle = createDrizzleMock({
      for: jest.fn().mockResolvedValue([persistedRow({ id: 'row-1' })]),
      delete: jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) }),
    });
    drizzle.db.where = lockWhere;
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.archiveByIdIfUnchanged('row-1', NOW_S, CANCELLED)).toBe(true);
    const { params } = new MySqlDialect().sqlToQuery(lockWhere.mock.calls[0][0] as SQL);
    expect(params).toEqual(['row-1', NOW_S]);
  });

  it('closes nothing when the row was asked again since the snapshot (signedAt moved)', async () => {
    const drizzle = createDrizzleMock();
    const service = new AsksService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.archiveByIdIfUnchanged('row-1', NOW_S, CANCELLED)).toBe(false);
    expect(drizzle.db.delete).not.toHaveBeenCalled();
  });
});
