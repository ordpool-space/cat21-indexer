/**
 * @test-kind unit
 * Real:   BidsService, the SDK's validateCat21BidPsbt (ordpool-sdk/cat21-validation), @scure/btc-signer, @scure/base;
 *         bid PSBTs built and buyer-signed by the SDK's buildSignedTestBid (ordpool-sdk/testing, fixed test keys)
 * Faked:  Drizzle db -> chainable jest.fn() query builder (hand-written)
 *         OrdClientService.getCatsAtOutput, ElectrsClientService -> jest.fn() (hand-written)
 * Proves: create runs the cheap pre-checks before parsing, gates the PSBT shape, hands every DTO field to the SDK
 *         validator and surfaces its reason as psbt-<reason>, consults electrs and ord, and upserts after archiving the
 *         bid it replaces; the reads filter by outpoint and buyer; every close archives before it deletes
 */
import { BadRequestException } from '@nestjs/common';
import { base64 } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { RawPSBTV0 } from '@scure/btc-signer/psbt';
import type { BidPrevouts } from 'ordpool-sdk/cat21-validation';
import {
  TEST_BID_BUYER_ORDINALS_ADDRESS,
  TEST_BID_BUYER_PAYMENT_ADDRESS,
  TEST_BID_SELLER_PAYMENT_ADDRESS,
  TEST_BID_STRANGER_ADDRESS,
  buildSignedTestBid,
  testFundingTxid,
} from 'ordpool-sdk/testing';

import type { SQL } from 'drizzle-orm';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { bidFunding } from '../shared/drizzle/schema/bid-funding';
import { bids } from '../shared/drizzle/schema/bids';
import { bidsArchive } from '../shared/drizzle/schema/orderbook-archive';
import { CANCELLED } from '../shared/drizzle/schema/orderbook-closure';
import type { TxIo } from '../sync/electrs-client.service';
import { BidsService } from './bids.service';

// ---------------------------------------------------------------------------
// This spec exercises the service's flow-control layer against real PSBT
// bytes: the SDK validator and @scure/btc-signer run for real, so a rejection
// code here is the one a client gets for the same bytes. Coverage focus:
//
//   * pre-check ordering (network → headline → floor before parsing)
//   * PSBT parse + shape gates (input/output count)
//   * SDK validator wiring (every expected* field, reasons as psbt-* codes)
//   * electrs buyer-input liveness, ord cats-bundle drift gate
//   * upsert + read-back happy path
//   * unique-key lookups + delete
// ---------------------------------------------------------------------------

const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';
const OTHER_TXID = 'ff'.repeat(32);
const BUYER_ORD_ADDR = TEST_BID_BUYER_ORDINALS_ADDRESS;
const BUYER_PAY_ADDR = TEST_BID_BUYER_PAYMENT_ADDRESS;
const SELLER_PAY_ADDR = TEST_BID_SELLER_PAYMENT_ADDRESS;
const CAT_VALUE_SATS = 546;
const BID_SATS = 21_000;

/** Four bytes that are valid base64 but not a PSBT: anything that parses them fails as psbt-malformed. */
const NOT_A_PSBT = 'AAECAw==';

/** The bid the default DTO describes, signed for real, with its prevouts. */
const DEFAULT_BID = buildSignedTestBid({
  sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS },
  priceSats: BID_SATS,
});
const VALID_PSBT = DEFAULT_BID.base64;

const validDto = (over: Partial<Parameters<BidsService['create']>[0]> = {}): Parameters<BidsService['create']>[0] => ({
  network: 'mainnet',
  catTxid: REAL_TXID,
  catVout: 0,
  cats: [42],
  headlineCatNumber: 42,
  bidSats: BID_SATS,
  buyerOrdinalsAddress: BUYER_ORD_ADDR,
  buyerPaymentAddress: BUYER_PAY_ADDR,
  sellerPaymentAddress: SELLER_PAY_ADDR,
  psbtBase64: VALID_PSBT,
  ...over,
});

const persistedRow = (over: Record<string, unknown> = {}) => ({
  id: 'uuid-1',
  network: 'mainnet',
  catTxid: REAL_TXID,
  catVout: 0,
  catsOnUtxo: [42],
  headlineCatNumber: 42,
  bidSats: BID_SATS,
  buyerOrdinalsAddress: BUYER_ORD_ADDR,
  buyerPaymentAddress: BUYER_PAY_ADDR,
  sellerPaymentAddress: SELLER_PAY_ADDR,
  psbtBase64: VALID_PSBT,
  createdAt: new Date('2026-07-22T10:00:00Z'),
  ...over,
});

/** The default bid's PSBT with some of its parts replaced. */
function psbtWith(opts: Partial<Parameters<typeof buildSignedTestBid>[0]>): string {
  return buildSignedTestBid({
    sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS },
    priceSats: BID_SATS,
    ...opts,
  }).base64;
}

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

function createOrdMock(opts: {
  catsAtOutput?: number[] | null;
  throwOnCatsAtOutput?: boolean;
} = {}) {
  const { catsAtOutput = [42], throwOnCatsAtOutput = false } = opts;
  return {
    getCatsAtOutput: jest.fn().mockImplementation(() => {
      if (throwOnCatsAtOutput) throw new Error('ord /output unreachable');
      return Promise.resolve(catsAtOutput);
    }),
  };
}

/** A tx as `getTxIo` reports it, confirmed, spending one made-up parent. */
function confirmedTx(txid: string): TxIo {
  return { txid, vin: [{ txid: 'cc'.repeat(32), vout: 0, prevoutValue: 100_000 }], vout: [], confirmation: { blockHeight: 900_000, blockTime: 1_795_000_000 } };
}

/** The same tx while unconfirmed, spending `parents`. */
function unconfirmedTx(txid: string, parents: { txid: string; vout: number }[]): TxIo {
  return { txid, vin: parents.map((p) => ({ ...p, prevoutValue: 100_000 })), vout: [], confirmation: null };
}

/**
 * Electrs mock. `getPrevout` serves the TRUE prevouts the SDK's crypto gate
 * pins and verifies against — defaulting to the default bid's, so a genuine
 * bid passes; a spec exercising the fetch-failure paths overrides `getPrevout`
 * directly. `getOutpointStatus` still backs the spent-vout spend probe and
 * defaults to `'unspent'`.
 */
function createElectrsMock(
  opts: { status?: 'spent' | 'unspent' | 'unknown'; prevouts?: BidPrevouts; txIo?: Record<string, TxIo | 'unknown' | 'not-found'> } = {},
) {
  const status = opts.status ?? 'unspent';
  const prevouts = opts.prevouts ?? DEFAULT_BID.prevouts;
  const txIo = opts.txIo ?? {};
  return asPostView({
    // A funding tx not named in `txIo` reads as confirmed.
    getTxIo: jest.fn().mockImplementation((txid: string) => Promise.resolve(txIo[txid] ?? confirmedTx(txid))),
    getOutpointStatus: jest.fn().mockResolvedValue(status),
    isOutpointSpent: jest.fn().mockResolvedValue(status === 'spent'),
    getPrevout: jest.fn().mockImplementation((txid: string, vout: number) =>
      Promise.resolve(prevouts.get(`${txid}:${vout}`) ?? 'not-found'),
    ),
  });
}

/** `create` reads the chain through `readingEachTxOnce()`; the mock answers there with itself. */
function asPostView<T extends object>(electrs: T): T & { readingEachTxOnce: () => T } {
  return { ...electrs, readingEachTxOnce: () => electrs };
}

// ---------------------------------------------------------------------------

describe('BidsService.create — pre-checks (cheap fails first)', () => {

  // Each case carries bytes that are not a PSBT: had the service parsed them
  // first, the code would be psbt-malformed. The pre-check code proves the
  // cheap gate ran before any parsing, and no IO was spent.

  it('rejects network-mismatch when DTO network is not the backend deployment', async () => {
    const ord = createOrdMock();
    const electrs = createElectrsMock();
    const service = new BidsService(createDrizzleMock() as never, ord as never, electrs as never);
    await expect(service.create(validDto({ network: 'testnet3', psbtBase64: NOT_A_PSBT }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'network-mismatch' }),
    });
    expect(ord.getCatsAtOutput).not.toHaveBeenCalled();
    expect(electrs.getOutpointStatus).not.toHaveBeenCalled();
  });

  it('picks up BACKEND_NETWORK from process.env at construction (regtest bypass)', async () => {
    const prev = process.env.BACKEND_NETWORK;
    process.env.BACKEND_NETWORK = 'regtest';
    try {
      const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
      await expect(service.create(validDto({ network: 'mainnet' }))).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'network-mismatch',
          detail: expect.stringContaining('serves regtest'),
        }),
      });
    } finally {
      if (prev === undefined) delete process.env.BACKEND_NETWORK;
      else process.env.BACKEND_NETWORK = prev;
    }
  });

  it('rejects headline-not-in-bundle when headlineCatNumber is missing from cats', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ headlineCatNumber: 999, cats: [42, 100], psbtBase64: NOT_A_PSBT }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'headline-not-in-bundle' }),
    });
  });

  it('rejects bid-below-orderbook-floor for bidSats below the spam gate', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ bidSats: 500, psbtBase64: NOT_A_PSBT }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'bid-below-orderbook-floor' }),
    });
  });
});

describe('BidsService.create — PSBT decode + shape', () => {

  it('rejects psbt-malformed when base64 decode fails', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ psbtBase64: '@@@invalid base64@@@' }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'psbt-malformed' }),
    });
  });

  it('rejects psbt-malformed when the bytes do not parse as a PSBT', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ psbtBase64: NOT_A_PSBT }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'psbt-malformed' }),
    });
  });

  it('rejects psbt-shape-invalid when PSBT has only 1 input (no buyer funding)', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ psbtBase64: psbtWith({ buyerFunding: [] }) }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'psbt-shape-invalid' }),
    });
  });

  it('rejects psbt-shape-invalid when PSBT has 4 outputs (over the 3 max)', async () => {
    const outputs = [
      { address: BUYER_ORD_ADDR, amount: CAT_VALUE_SATS },
      { address: SELLER_PAY_ADDR, amount: BID_SATS + CAT_VALUE_SATS },
      { address: BUYER_PAY_ADDR, amount: 10_000 },
      { address: BUYER_PAY_ADDR, amount: 5_000 },
    ];
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ psbtBase64: psbtWith({ outputs }) }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'psbt-shape-invalid' }),
    });
  });
});

describe('BidsService.create: how much one bid may ask of the chain', () => {
  const coins = (n: number) => Array.from({ length: n }, (_, i) => ({ txid: testFundingTxid(i + 1), vout: 0, value: 40_000 }));
  const post = (buyerFunding: { txid: string; vout: number; value: number }[], txIo: Record<string, TxIo> = {}) => {
    const bid = buildSignedTestBid({ sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS }, priceSats: BID_SATS, buyerFunding });
    const electrs = createElectrsMock({ prevouts: bid.prevouts, txIo });
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow()]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, electrs as never);
    return { result: service.create(validDto({ psbtBase64: bid.base64 })), electrs, drizzle };
  };

  it('accepts 20 buyer coins and refuses 21 before any chain read', async () => {
    await expect(post(coins(20)).result).resolves.toMatchObject({ bidSats: BID_SATS });
    const { result, electrs } = post(coins(21));
    await expect(result).rejects.toMatchObject({ response: { code: 'psbt-shape-invalid', detail: 'PSBT may have at most 20 buyer funding inputs' } });
    expect(electrs.getPrevout).not.toHaveBeenCalled();
  });

  it.each([
    ['a buyer coin named twice', () => [...coins(2), coins(1)[0]]],
    ['the cat coin named as a buyer coin', () => [...coins(1), { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS }]],
  ])('refuses %s before any chain read', async (_case, funding) => {
    const { result, electrs } = post(funding());
    await expect(result).rejects.toMatchObject({ response: { code: 'psbt-shape-invalid', detail: 'PSBT must spend each coin once' } });
    expect(electrs.getPrevout).not.toHaveBeenCalled();
  });

  it('accepts unconfirmed funding with 100 inputs together and refuses 101, storing nothing', async () => {
    const parents = (n: number) => Array.from({ length: n }, (_, i) => ({ txid: 'e5'.repeat(32), vout: i }));
    const [a, b] = coins(2);
    const funding = (n: number) => ({ [a.txid]: unconfirmedTx(a.txid, parents(60)), [b.txid]: unconfirmedTx(b.txid, parents(n - 60)) });
    await expect(post([a, b], funding(100)).result).resolves.toMatchObject({ bidSats: BID_SATS });
    const { result, drizzle } = post([a, b], funding(101));
    await expect(result).rejects.toMatchObject({
      response: { code: 'funding-too-many-inputs', detail: 'The unconfirmed funding has too many inputs. Bid again once it is confirmed.' },
    });
    expect(drizzle.db.insert).not.toHaveBeenCalled();
  });
});

describe('BidsService.create: SDK validator wiring (every DTO field reaches it)', () => {

  // Each case signs a PSBT that disagrees with the DTO in exactly one field
  // the service hands the SDK validator. The psbt-<reason> code proves the
  // field was forwarded and the SDK's reason surfaced verbatim; a field the
  // service dropped or swapped would let that case through or name another
  // reason.
  it.each([
    ['expectedSellerUtxo', 'missing-seller-input', () => validDto({ psbtBase64: psbtWith({ sellerUtxo: { txid: OTHER_TXID, vout: 0, value: CAT_VALUE_SATS } }) })],
    ['expectedSellerPaymentAddress', 'payment-output-wrong-address', () => validDto({ sellerPaymentAddress: TEST_BID_STRANGER_ADDRESS })],
    ['expectedBuyerReceiveAddress', 'cat-output-wrong-address', () => validDto({ buyerOrdinalsAddress: TEST_BID_STRANGER_ADDRESS })],
    ['expectedBuyerChangeAddress', 'change-output-wrong-address', () => validDto({ buyerPaymentAddress: TEST_BID_STRANGER_ADDRESS })],
    ['expectedExactPrice', 'wrong-price-exact', () => validDto({ bidSats: BID_SATS + 1 })],
  ])('%s: a mismatch surfaces as psbt-%s', async (_field, reason, dto) => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(dto())).rejects.toMatchObject({
      response: expect.objectContaining({ code: `psbt-${reason}` }),
    });
  });

  it('surfaces a cat output below its dust floor as psbt-wrong-postage', async () => {
    const outputs = [
      { address: BUYER_ORD_ADDR, amount: 200 },
      { address: SELLER_PAY_ADDR, amount: BID_SATS + CAT_VALUE_SATS },
      { address: BUYER_PAY_ADDR, amount: 10_000 },
    ];
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ psbtBase64: psbtWith({ outputs }) }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'psbt-wrong-postage' }),
    });
  });

  it('surfaces a buyer input signed other than SIGHASH_ALL as psbt-sighash-not-all', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto({ psbtBase64: psbtWith({ buyerSighash: btc.SigHash.NONE }) }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'psbt-sighash-not-all' }),
    });
  });

  it('a rejected PSBT costs no electrs or ord lookup', async () => {
    const ord = createOrdMock();
    const electrs = createElectrsMock();
    const service = new BidsService(createDrizzleMock() as never, ord as never, electrs as never);
    await expect(service.create(validDto({ bidSats: BID_SATS + 1 }))).rejects.toBeInstanceOf(BadRequestException);
    expect(electrs.getOutpointStatus).not.toHaveBeenCalled();
    expect(ord.getCatsAtOutput).not.toHaveBeenCalled();
  });
});

describe('BidsService.create: electrs + ord', () => {

  it('checks every buyer funding input against electrs, by its real outpoint', async () => {
    const bid = buildSignedTestBid({
      sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS },
      priceSats: BID_SATS,
      buyerFunding: [
        { txid: testFundingTxid(0xaa), vout: 1, value: 60_000 },
        { txid: testFundingTxid(0xbb), vout: 3, value: 40_000 },
      ],
    });
    const electrs = createElectrsMock({ prevouts: bid.prevouts });
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow()]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, electrs as never);
    await service.create(validDto({ psbtBase64: bid.base64 }));
    expect(electrs.getOutpointStatus.mock.calls).toEqual([
      [testFundingTxid(0xaa), 1],
      [testFundingTxid(0xbb), 3],
    ]);
  });

  // A5 seam: the chain prevouts the service fetches must actually reach the
  // SDK's crypto gate. These three prove the wiring; the signature math itself
  // is proven in the SDK's verify-bid-input-signatures spec.
  it('rejects psbt-prevout-amount-mismatch when electrs reports a different input value than the PSBT claims', async () => {
    // Serve the funding input with a value that disagrees with the signed
    // witnessUtxo: the crypto gate pins witnessUtxo to the chain and rejects.
    const tampered: BidPrevouts = new Map(DEFAULT_BID.prevouts);
    const fundingKey = `${testFundingTxid(0xaa)}:1`;
    const real = DEFAULT_BID.prevouts.get(fundingKey)!;
    tampered.set(fundingKey, { script: real.script, amountSats: real.amountSats + 1 });
    const service = new BidsService(
      createDrizzleMock() as never,
      createOrdMock() as never,
      createElectrsMock({ prevouts: tampered }) as never,
    );
    await expect(service.create(validDto())).rejects.toMatchObject({
      response: { code: 'psbt-prevout-amount-mismatch' },
    });
  });

  it('rejects psbt-buyer-input-unspendable when a buyer input has no chain prevout (phantom)', async () => {
    // getPrevout 'not-found' for every outpoint: the funding input is a phantom.
    const electrs = asPostView({
      getOutpointStatus: jest.fn().mockResolvedValue('unspent'),
      isOutpointSpent: jest.fn().mockResolvedValue(false),
      getPrevout: jest.fn().mockResolvedValue('not-found'),
    });
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, electrs as never);
    await expect(service.create(validDto())).rejects.toMatchObject({
      response: { code: 'psbt-buyer-input-unspendable' },
    });
  });

  it('rejects prevout-fetch-failed (fail closed) when a prevout cannot be read from electrs', async () => {
    // An electrs blip on the prevout read: a bid we cannot verify against the
    // chain is not accepted, unlike the spend probe which tolerates a blip.
    const electrs = asPostView({
      getOutpointStatus: jest.fn().mockResolvedValue('unspent'),
      isOutpointSpent: jest.fn().mockResolvedValue(false),
      getPrevout: jest.fn().mockResolvedValue('unknown'),
    });
    const service = new BidsService(createDrizzleMock() as never, createOrdMock() as never, electrs as never);
    await expect(service.create(validDto())).rejects.toMatchObject({
      response: { code: 'prevout-fetch-failed' },
    });
  });

  it('rejects ord-lookup-failed when the /output call throws', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock({ throwOnCatsAtOutput: true }) as never, createElectrsMock() as never);
    await expect(service.create(validDto())).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'ord-lookup-failed' }),
    });
  });

  it('rejects cat-not-found when /output returns null', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock({ catsAtOutput: null }) as never, createElectrsMock() as never);
    await expect(service.create(validDto())).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'cat-not-found' }),
    });
  });

  it('rejects cat-not-found when /output returns empty cats', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock({ catsAtOutput: [] }) as never, createElectrsMock() as never);
    await expect(service.create(validDto())).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'cat-not-found' }),
    });
  });

  it('rejects cats-bundle-drift when the live bundle differs from the signed one', async () => {
    const service = new BidsService(createDrizzleMock() as never, createOrdMock({ catsAtOutput: [42, 99] }) as never, createElectrsMock() as never);
    await expect(service.create(validDto({ cats: [42] }))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'cats-bundle-drift' }),
    });
  });

  it('rejects psbt-buyer-input-unspendable when electrs reports a buyer input as spent (phantom txid or double-spend)', async () => {
    const service = new BidsService(
      createDrizzleMock() as never,
      createOrdMock() as never,
      createElectrsMock({ status: 'spent' }) as never,
    );
    await expect(service.create(validDto())).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'psbt-buyer-input-unspendable' }),
    });
  });

  it('accepts a bid when electrs reports the buyer input as `unknown` (fail-safe on electrs blip)', async () => {
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow()]) });
    const service = new BidsService(
      drizzle as never,
      createOrdMock() as never,
      createElectrsMock({ status: 'unknown' }) as never,
    );
    await expect(service.create(validDto())).resolves.toMatchObject({ catTxid: REAL_TXID, bidSats: BID_SATS });
  });
});

describe('BidsService.create — happy path + upsert', () => {

  it('inserts on ok + on-chain match and reads back the DTO', async () => {
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow()]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    const result = await service.create(validDto());
    expect(result).toMatchObject({
      network: 'mainnet',
      catTxid: REAL_TXID,
      catVout: 0,
      cats: [42],
      bidSats: BID_SATS,
      buyerOrdinalsAddress: BUYER_ORD_ADDR,
      sellerPaymentAddress: SELLER_PAY_ADDR,
    });
    expect(result.psbtBase64).toBe(VALID_PSBT);
    expect(result.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(drizzle.db.values).toHaveBeenCalledWith(
      expect.objectContaining({ psbtBase64: VALID_PSBT, bidSats: BID_SATS, unconfirmedFunding: null }),
    );
    expect(drizzle.db.onDuplicateKeyUpdate).toHaveBeenCalled();
  });

  // The family rule "Cat-touching transactions do exactly what ord does": ord checks no lock time on an offer, so a bid's
  // lock time is the buyer's business and no reason to refuse it.
  it.each([
    ['no lock time', 0],
    ['a height far ahead', 2_000_000],
    ['a moment far ahead', 2_000_000_000],
  ])('accepts a bid with %s and stores it as sent', async (_what, lockTime) => {
    const bid = buildSignedTestBid({ sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS }, priceSats: BID_SATS, lockTime });
    expect(btc.Transaction.fromPSBT(bid.bytes, { allowUnknownOutputs: true }).lockTime).toBe(lockTime);
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow({ psbtBase64: bid.base64 })]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock({ prevouts: bid.prevouts }) as never);
    await expect(service.create(validDto({ psbtBase64: bid.base64 }))).resolves.toMatchObject({ psbtBase64: bid.base64, bidSats: BID_SATS });
    expect(drizzle.db.values).toHaveBeenCalledWith(expect.objectContaining({ psbtBase64: bid.base64 }));
  });

  it('accepts a bid whose buyer coins carry a relative lock', async () => {
    const bid = buildSignedTestBid({ sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS }, priceSats: BID_SATS, buyerSequence: 144 });
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow({ psbtBase64: bid.base64 })]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock({ prevouts: bid.prevouts }) as never);
    await expect(service.create(validDto({ psbtBase64: bid.base64 }))).resolves.toMatchObject({ psbtBase64: bid.base64 });
  });

  it.each([
    ['inputs-below-outputs', (needed: number) => needed - 1],
    ['fee-below-minimum', (needed: number) => needed + 1],
  ])('answers psbt-%s and stores nothing when the coins do not carry the bid', async (reason, coinSats) => {
    // Price and cat to the seller, the cat to the buyer, 40,000 sats change; the cat coin brings its own value.
    const needed = BID_SATS + CAT_VALUE_SATS + 40_000;
    const bid = buildSignedTestBid({
      sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS },
      priceSats: BID_SATS,
      buyerFunding: [{ txid: testFundingTxid(0xaa), vout: 1, value: coinSats(needed) }],
    });
    const drizzle = createDrizzleMock();
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock({ prevouts: bid.prevouts }) as never);
    await expect(service.create(validDto({ psbtBase64: bid.base64 }))).rejects.toMatchObject({ response: { code: `psbt-${reason}` } });
    expect(drizzle.db.insert).not.toHaveBeenCalled();
  });

  // The PSBT names no value for the buyer's coin, so only the chain can say what it holds.
  it.each([
    ['enough', 1_000, null],
    ['too little', -1, 'psbt-inputs-below-outputs'],
  ])('goes by the chain for a coin whose value the PSBT leaves out: %s', async (_what, beyondOutputs, code) => {
    const bid = buildSignedTestBid({
      sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS },
      priceSats: BID_SATS,
      buyerFunding: [{ txid: testFundingTxid(0xaa), vout: 1, value: BID_SATS + CAT_VALUE_SATS + 40_000 + beyondOutputs }],
    });
    const raw = RawPSBTV0.decode(bid.bytes);
    const { witnessUtxo, ...withoutValue } = raw.inputs[1];
    expect(witnessUtxo).toBeDefined();
    const psbtBase64 = base64.encode(RawPSBTV0.encode({ ...raw, inputs: [raw.inputs[0], withoutValue] }));
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow({ psbtBase64 })]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock({ prevouts: bid.prevouts }) as never);
    const answer = await service.create(validDto({ psbtBase64 })).then(() => null, (err: { response: { code: string } }) => err.response.code);
    expect([answer, drizzle.db.insert.mock.calls.length > 0]).toEqual([code, code === null]);
  });

  it('stores the PSBT without what does not belong to the bid', async () => {
    const raw = RawPSBTV0.decode(DEFAULT_BID.bytes);
    const note: [Uint8Array, Uint8Array] = [new Uint8Array([1]), new Uint8Array(500)];
    const sent = base64.encode(RawPSBTV0.encode({ ...raw, global: { ...raw.global, proprietary: [note] } }));
    expect(sent).not.toBe(VALID_PSBT);
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow()]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    await service.create(validDto({ psbtBase64: sent }));
    expect(drizzle.db.values).toHaveBeenCalledWith(expect.objectContaining({ psbtBase64: VALID_PSBT }));
  });

  it('records each unconfirmed funding tx once with the outpoints it spends, on insert and on re-bid', async () => {
    // Three buyer inputs: two from one unconfirmed tx, one from a confirmed tx.
    const UNCONF = testFundingTxid(0xaa);
    const CONF = testFundingTxid(0xbb);
    const bid = buildSignedTestBid({
      sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS },
      priceSats: BID_SATS,
      buyerFunding: [
        { txid: UNCONF, vout: 0, value: 30_000 },
        { txid: UNCONF, vout: 1, value: 30_000 },
        { txid: CONF, vout: 2, value: 40_000 },
      ],
    });
    const parents = [{ txid: 'e5'.repeat(32), vout: 4 }, { txid: 'e6'.repeat(32), vout: 0 }];
    const electrs = createElectrsMock({ prevouts: bid.prevouts, txIo: { [UNCONF]: unconfirmedTx(UNCONF, parents) } });
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow()]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, electrs as never);

    await service.create(validDto({ psbtBase64: bid.base64 }));

    const expected = [{ txid: UNCONF, parents }];
    expect(drizzle.db.values).toHaveBeenCalledWith(expect.objectContaining({ unconfirmedFunding: expected }));
    const update = drizzle.db.onDuplicateKeyUpdate.mock.calls[1][0] as { set: { unconfirmedFunding: unknown } };
    expect(update.set.unconfirmedFunding).toEqual(expected);
    // One read per distinct funding tx; the seller's cat input is not read.
    expect(electrs.getTxIo.mock.calls).toEqual([[UNCONF], [CONF]]);
  });

  it('accepts the bid and records nothing for a funding tx electrs cannot read at that moment', async () => {
    const bid = buildSignedTestBid({
      sellerUtxo: { txid: REAL_TXID, vout: 0, value: CAT_VALUE_SATS },
      priceSats: BID_SATS,
      buyerFunding: [{ txid: testFundingTxid(0xaa), vout: 1, value: 100_000 }],
    });
    const electrs = createElectrsMock({ prevouts: bid.prevouts, txIo: { [testFundingTxid(0xaa)]: 'unknown' } });
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow()]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, electrs as never);

    await expect(service.create(validDto({ psbtBase64: bid.base64 }))).resolves.toMatchObject({ bidSats: BID_SATS });
    expect(drizzle.db.values).toHaveBeenCalledWith(expect.objectContaining({ unconfirmedFunding: null }));
  });

  it('archives the bid a re-bid replaces as `superseded`, opened at its createdAt, and opens the new version now', async () => {
    const openedAt = new Date('2026-11-01T10:00:00.000Z');
    const replaced = persistedRow({ id: 'bid-old', bidSats: BID_SATS - 1_000, createdAt: openedAt });
    const drizzle = createDrizzleMock({
      // First the holders of the bid's coins (nobody else), then the bids it replaces.
      for: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([replaced]),
      limit: jest.fn().mockResolvedValue([persistedRow()]),
    });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);

    await service.create(validDto());

    expect(drizzle.db.insert.mock.calls.map(([table]) => table)).toEqual([bidFunding, bidsArchive, bids, bidFunding]);
    const { id: _replacedId, ...replacedColumns } = replaced;
    expect(drizzle.db.values.mock.calls[1][0]).toEqual([
      {
        ...replacedColumns,
        bidId: 'bid-old',
        openedAt,
        closeReason: 'superseded',
        settleTxid: null,
        saleSats: null,
        settleBlockHeight: null,
        settleBlockTime: null,
      },
    ]);
    const update = drizzle.db.onDuplicateKeyUpdate.mock.calls[1][0] as { set: { createdAt: Date } };
    expect(update.set.createdAt.getTime()).toBeGreaterThan(openedAt.getTime());
  });

  it('accepts a cat that sits on a non-zero output, validating against that outpoint', async () => {
    const ord = createOrdMock();
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([persistedRow({ catVout: 1 })]) });
    const bid = buildSignedTestBid({
      sellerUtxo: { txid: REAL_TXID, vout: 1, value: CAT_VALUE_SATS },
      priceSats: BID_SATS,
    });
    const service = new BidsService(drizzle as never, ord as never, createElectrsMock({ prevouts: bid.prevouts }) as never);
    await expect(service.create(validDto({ catVout: 1, psbtBase64: bid.base64 }))).resolves.toMatchObject({ catVout: 1 });
    expect(ord.getCatsAtOutput).toHaveBeenCalledWith(REAL_TXID, 1);
  });

  it('read-back returns the multi-cat bundle exactly as persisted', async () => {
    const drizzle = createDrizzleMock({
      limit: jest.fn().mockResolvedValue([persistedRow({ catsOnUtxo: [0, 42, 100], headlineCatNumber: 0 })]),
    });
    const service = new BidsService(
      drizzle as never,
      createOrdMock({ catsAtOutput: [0, 42, 100] }) as never,
      createElectrsMock() as never,
    );
    const result = await service.create(validDto({ cats: [0, 42, 100], headlineCatNumber: 0 }));
    expect(result.cats).toEqual([0, 42, 100]);
  });

  it('throws persist-race when readback returns nothing (concurrent archive run)', async () => {
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue([]) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    await expect(service.create(validDto())).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'persist-race' }),
    });
  });
});

describe('BidsService.findByOutpoint (seller view — bids on my cat)', () => {

  it('returns all bids for the UTXO', async () => {
    const rows = [
      persistedRow({ id: 'a', bidSats: 30_000, buyerOrdinalsAddress: 'bc1p-a' }),
      persistedRow({ id: 'b', bidSats: 21_000, buyerOrdinalsAddress: 'bc1p-b' }),
    ];
    const drizzle = createDrizzleMock({ limit: jest.fn().mockResolvedValue(rows) });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    const result = await service.findByOutpoint('mainnet', REAL_TXID, 0);
    expect(result).toHaveLength(2);
    expect(result[0].bidSats).toBe(30_000);
    expect(result[1].bidSats).toBe(21_000);
    expect(drizzle.db.limit.mock.calls).toEqual([[100]]);
  });

  it('leaves out what only the archiver needs', async () => {
    const drizzle = createDrizzleMock();
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    await service.findByOutpoint('mainnet', REAL_TXID, 0);
    expect(Object.keys(drizzle.db.select.mock.calls[0][0] as object).sort()).toEqual([
      'bidSats', 'buyerOrdinalsAddress', 'buyerPaymentAddress', 'catTxid', 'catVout', 'catsOnUtxo', 'createdAt',
      'headlineCatNumber', 'id', 'network', 'psbtBase64', 'sellerPaymentAddress',
    ]);
  });

  it('returns empty array when no bids exist on the UTXO', async () => {
    const drizzle = createDrizzleMock();
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.findByOutpoint('mainnet', OTHER_TXID, 0)).toEqual([]);
  });
});

describe('BidsService.findPaginated — bounds', () => {

  const service = () => new BidsService(createDrizzleMock() as never, createOrdMock() as never, createElectrsMock() as never);

  it('rejects itemsPerPage=0', async () => {
    await expect(service().findPaginated(0, 1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects itemsPerPage>100', async () => {
    await expect(service().findPaginated(101, 1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects currentPage=0', async () => {
    await expect(service().findPaginated(25, 0)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('BidsService.cancelByOutpointAndBuyer', () => {

  it('locks the bid filtering on ALL FOUR unique-key fields, buyer included, and archives it as `cancelled`', async () => {
    let capturedWhere: SQL | undefined;
    const drizzle = createDrizzleMock({
      for: jest.fn().mockResolvedValue([persistedRow({ id: 'bid-1' })]),
      delete: jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) }),
    });
    drizzle.db.where = jest.fn((cond: SQL) => {
      capturedWhere = cond;
      return drizzle.db;
    });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.cancelByOutpointAndBuyer('mainnet', REAL_TXID, 0, BUYER_ORD_ADDR)).toBe(true);

    // Compile the real predicate and assert its bound params, not just that
    // where() was called. Dropping the buyerOrdinalsAddress eq (which would make
    // a withdraw close EVERY buyer's bid on the outpoint) changes these params and
    // reds this test.
    expect(capturedWhere).toBeDefined();
    const { params } = new MySqlDialect().sqlToQuery(capturedWhere as SQL);
    expect(params).toEqual(['mainnet', REAL_TXID, 0, BUYER_ORD_ADDR]);
    expect(drizzle.db.insert).toHaveBeenCalledWith(bidsArchive);
    expect(drizzle.db.values.mock.calls[0][0]).toEqual([expect.objectContaining({ bidId: 'bid-1', closeReason: 'cancelled' })]);
    expect(drizzle.db.delete).toHaveBeenCalledWith(bids);
  });
});

describe('BidsService.archiveIfUnchanged (archiver close)', () => {
  it('locks the bid by id AND the PSBT the archiver read, then archives it with the closure', async () => {
    let capturedWhere: SQL | undefined;
    const drizzle = createDrizzleMock({
      for: jest.fn().mockResolvedValue([persistedRow({ id: 'bid-1' })]),
      delete: jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) }),
    });
    drizzle.db.where = jest.fn((cond: SQL) => {
      capturedWhere = cond;
      return drizzle.db;
    });
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    const settleTxid = 'cd'.repeat(32);
    const closure = { reason: 'sold' as const, settleTxid, saleSats: BID_SATS, settleBlock: { height: 900_002, time: 1_795_000_600 } };

    expect(await service.archiveIfUnchanged('bid-1', VALID_PSBT, closure)).toBe(true);

    expect(new MySqlDialect().sqlToQuery(capturedWhere as SQL).params).toEqual(['bid-1', VALID_PSBT]);
    expect(drizzle.db.values.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        bidId: 'bid-1',
        closeReason: 'sold',
        settleTxid,
        saleSats: BID_SATS,
        settleBlockHeight: 900_002,
        settleBlockTime: 1_795_000_600,
      }),
    ]);
  });

  it('closes nothing when the buyer re-bid since the snapshot (PSBT replaced)', async () => {
    const drizzle = createDrizzleMock();
    const service = new BidsService(drizzle as never, createOrdMock() as never, createElectrsMock() as never);
    expect(await service.archiveIfUnchanged('bid-1', VALID_PSBT, CANCELLED)).toBe(false);
    expect(drizzle.db.insert).not.toHaveBeenCalled();
    expect(drizzle.db.delete).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// findPaginated happy-path needs a two-query mock: the rows query ends at
// `.offset()`, the count query is `select({ total: count() }).from()`. We key
// off whether `select` was called with an argument to hand back the right
// terminal.
// ---------------------------------------------------------------------------
function paginatedDrizzle(rows: unknown[], total: number) {
  const offset = jest.fn().mockResolvedValue(rows);
  const rowsChain: Record<string, jest.Mock> = {
    from: jest.fn(() => rowsChain as unknown as jest.Mock),
    orderBy: jest.fn(() => rowsChain as unknown as jest.Mock),
    limit: jest.fn(() => rowsChain as unknown as jest.Mock),
    offset,
  };
  const countChain = { from: jest.fn().mockResolvedValue([{ total }]) };
  // Shaped like createDrizzleMock's return ({ db }) so it can be passed
  // straight to the constructor; `offset` rides along for assertions.
  return { db: { select: jest.fn((arg?: unknown) => (arg === undefined ? rowsChain : countChain)) }, offset };
}

describe('BidsService.network', () => {
  it('exposes the backend deployment network (mainnet by default in tests)', () => {
    const service = new BidsService(
      createDrizzleMock() as never,
      createOrdMock() as never,
      createElectrsMock() as never,
    );
    expect(service.network).toBe('mainnet');
  });
});

describe('BidsService.findPaginated — happy path', () => {
  it('maps rows to DTOs, passes through total, and applies the (page-1)*perPage offset', async () => {
    const rows = [
      persistedRow({ id: 'p1', bidSats: 25_000 }),
      persistedRow({ id: 'p2', bidSats: 21_000 }),
    ];
    const mock = paginatedDrizzle(rows, 42);
    const service = new BidsService(mock as never, createOrdMock() as never, createElectrsMock() as never);

    const res = await service.findPaginated(25, 2);

    expect(res).toMatchObject({ total: 42, currentPage: 2, itemsPerPage: 25 });
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ id: 'p1', bidSats: 25_000, cats: [42] });
    expect(res.items[1]).toMatchObject({ id: 'p2', bidSats: 21_000 });
    // offset for page 2 at 25/page is 25 — pins the pagination math
    expect(mock.offset).toHaveBeenCalledWith(25);
  });

  it('offset is 0 on page 1', async () => {
    const mock = paginatedDrizzle([persistedRow()], 1);
    const service = new BidsService(mock as never, createOrdMock() as never, createElectrsMock() as never);
    await service.findPaginated(10, 1);
    expect(mock.offset).toHaveBeenCalledWith(0);
  });
});
