/**
 * @test-kind unit
 * Real:   spendSettlesBid, listingSaleSats, readCatUtxoSpend, @scure/btc-signer PSBTs
 * Faked:  ElectrsClientService -> jest.fn() returning TxIo values; their scripts and addresses come from
 *         the captured mainnet tx in test/fixtures/esplora (our electrs, 2026-11-28)
 * Proves: a bid is `sold` only by a spend with exactly its PSBT's inputs and outputs; a listing is `sold`
 *         only by an ord-offer-shaped spend paying its payTo, priced as output 1 minus the cat value;
 *         an electrs blip defers instead of producing a reason; a settle's block comes from its
 *         confirmation and stays null until there is one
 */
import { base64, hex } from '@scure/base';
import * as btc from '@scure/btc-signer';

import type { TxIo } from '../sync/electrs-client.service';
import {
  closesOrder,
  confirmArchivedSettles,
  confirmationsAt,
  listingSaleSats,
  ORDERBOOK_CLOSE_CONFIRMATIONS,
  readCatUtxoSpend,
  settleClosure,
  spendSettlesBid,
} from './orderbook-settle';

// Scripts and addresses of the captured tx 484b0fee…e2a2 (cat #1385's mint).
const P2TR_SCRIPT = '5120e98eb40e0da410a1b74f5b2626208b2fa0a59b9b723edfb4afffe368a3191723';
const P2TR_ADDR = 'bc1pax8tgrsd5sg2rd60tvnzvgyt97s2txumwgldld90ll3k3gcezu3ss6wd4x';
const P2SH_SCRIPT = 'a9140bb02c6c1c044b49c48bcfce489529871b2970c587';
const P2SH_ADDR = '32kpQQSats8JNBtD931rZYmQKE3NiDCsdb';

const CAT_TXID = '484b0fee5a450f29e0fb2f38115624a0952b6341a4498bd02718ec17dfd1e2a2';
const FUND_TXID = '8d1b996a2cd77bf105a7ed970d186514fa448e7f761386a0dfe83531b5b76079';
const SETTLE_TXID = '2b2a24a9cd1892c9a0ae3dbfa8b01017c3ff6a9cb9083e34ff7061777d8658a7';

const CAT_VALUE = 2_500; // non-546, so the price derivation is not anchored on dust
const PRICE = 30_000;

/** A buy-offer PSBT in ord's layout: in0 = cat, in1 = buyer funding; out0 = cat, out1 = seller, out2 = change. */
function offerPsbt(): string {
  const tx = new btc.Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true });
  tx.addInput({ txid: CAT_TXID, index: 0, witnessUtxo: { script: hex.decode(P2TR_SCRIPT), amount: BigInt(CAT_VALUE) } });
  tx.addInput({ txid: FUND_TXID, index: 1, witnessUtxo: { script: hex.decode(P2SH_SCRIPT), amount: 57_522n } });
  tx.addOutput({ script: hex.decode(P2TR_SCRIPT), amount: BigInt(CAT_VALUE) });
  tx.addOutput({ script: hex.decode(P2SH_SCRIPT), amount: BigInt(PRICE + CAT_VALUE) });
  tx.addOutput({ script: hex.decode(P2TR_SCRIPT), amount: 20_000n });
  return base64.encode(tx.toPSBT());
}

/** The broadcast of `offerPsbt()`, as `getTxIo` reports it. */
function settleIo(): TxIo {
  return {
    txid: SETTLE_TXID,
    vin: [
      { txid: CAT_TXID, vout: 0, prevoutValue: CAT_VALUE },
      { txid: FUND_TXID, vout: 1, prevoutValue: 57_522 },
    ],
    vout: [
      { scriptpubkey: P2TR_SCRIPT, address: P2TR_ADDR, value: CAT_VALUE },
      { scriptpubkey: P2SH_SCRIPT, address: P2SH_ADDR, value: PRICE + CAT_VALUE },
      { scriptpubkey: P2TR_SCRIPT, address: P2TR_ADDR, value: 20_000 },
    ],
    confirmation: { blockHeight: 838_656, blockTime: 1_712_783_853 },
  };
}

describe('spendSettlesBid', () => {
  it('is true for the broadcast of exactly this PSBT', () => {
    expect(spendSettlesBid(offerPsbt(), settleIo())).toBe(true);
  });

  it('is false when one output amount differs', () => {
    const io = settleIo();
    io.vout[1].value -= 1;
    expect(spendSettlesBid(offerPsbt(), io)).toBe(false);
  });

  it('is false when one output script differs', () => {
    const io = settleIo();
    io.vout[1].scriptpubkey = P2TR_SCRIPT;
    expect(spendSettlesBid(offerPsbt(), io)).toBe(false);
  });

  it('is false when the inputs are in another order', () => {
    const io = settleIo();
    io.vin.reverse();
    expect(spendSettlesBid(offerPsbt(), io)).toBe(false);
  });

  it('is false for an extra output', () => {
    const io = settleIo();
    io.vout.push({ scriptpubkey: P2TR_SCRIPT, address: P2TR_ADDR, value: 1_000 });
    expect(spendSettlesBid(offerPsbt(), io)).toBe(false);
  });

  it('is false for a PSBT that does not parse', () => {
    expect(spendSettlesBid('bm90LWEtcHNidA==', settleIo())).toBe(false);
  });
});

describe('listingSaleSats', () => {
  const listing = { catTxid: CAT_TXID, catVout: 0, payTo: P2SH_ADDR };

  it('is output 1 minus the cat value for an ord-offer spend paying payTo', () => {
    expect(listingSaleSats(listing, settleIo())).toBe(PRICE);
  });

  it('is null when output 1 pays another address', () => {
    expect(listingSaleSats({ ...listing, payTo: P2TR_ADDR }, settleIo())).toBeNull();
  });

  it('is null when output 0 does not keep the cat value', () => {
    const io = settleIo();
    io.vout[0].value = 546;
    expect(listingSaleSats(listing, io)).toBeNull();
  });

  it('is null when input 0 is not the listed outpoint', () => {
    expect(listingSaleSats({ ...listing, catVout: 1 }, settleIo())).toBeNull();
  });

  it('is null for a plain transfer with a single output', () => {
    const io = settleIo();
    io.vout = [io.vout[0]];
    expect(listingSaleSats(listing, io)).toBeNull();
  });
});

describe('readCatUtxoSpend', () => {
  const electrs = (spending: unknown, io: unknown) => ({
    getSpendingTx: jest.fn().mockResolvedValue(spending),
    getTxIo: jest.fn().mockResolvedValue(io),
  });
  /** The tip at which the settle tx (block 838 656) has `n` confirmations. */
  const tipFor = (n: number) => 838_656 + n - 1;

  it('returns the spending tx read in full once it has two confirmations', async () => {
    const e = electrs({ spent: true, txid: SETTLE_TXID }, settleIo());
    expect(await readCatUtxoSpend(e, CAT_TXID, 0, tipFor(2))).toEqual({ kind: 'spent', spend: settleIo() });
    expect(e.getTxIo).toHaveBeenCalledWith(SETTLE_TXID);
  });

  it('defers a spend confirmed only once, and one still in the mempool (a reorg could undo it)', async () => {
    expect(await readCatUtxoSpend(electrs({ spent: true, txid: SETTLE_TXID }, settleIo()), CAT_TXID, 0, tipFor(1))).toBe('defer');
    const mempool = { ...settleIo(), confirmation: null };
    expect(await readCatUtxoSpend(electrs({ spent: true, txid: SETTLE_TXID }, mempool), CAT_TXID, 0, tipFor(9))).toBe('defer');
  });

  it('returns unspent when electrs reports the outpoint unspent', async () => {
    expect(await readCatUtxoSpend(electrs({ spent: false }, null), CAT_TXID, 0, tipFor(2))).toEqual({ kind: 'unspent' });
  });

  it('defers on an outspend blip, and on a spending tx electrs cannot read yet', async () => {
    expect(await readCatUtxoSpend(electrs('unknown', null), CAT_TXID, 0, tipFor(2))).toBe('defer');
    expect(await readCatUtxoSpend(electrs({ spent: true, txid: SETTLE_TXID }, 'unknown'), CAT_TXID, 0, tipFor(2))).toBe('defer');
    expect(await readCatUtxoSpend(electrs({ spent: true, txid: SETTLE_TXID }, 'not-found'), CAT_TXID, 0, tipFor(2))).toBe('defer');
  });
});

describe('closesOrder (ORDERBOOK_CLOSE_CONFIRMATIONS)', () => {
  it('closes at two confirmations and not before; never while unconfirmed', () => {
    expect(ORDERBOOK_CLOSE_CONFIRMATIONS).toBe(2);
    expect(confirmationsAt(settleIo(), 838_656)).toBe(1);
    expect(closesOrder(settleIo(), 838_656)).toBe(false);
    expect(closesOrder(settleIo(), 838_657)).toBe(true);
    expect(closesOrder({ ...settleIo(), confirmation: null }, 900_000)).toBe(false);
  });
});

describe('settleClosure', () => {
  it('is `sold` with the price, the settle tx and its block when the caller matched the spend', () => {
    expect(settleClosure(settleIo(), PRICE)).toEqual({
      reason: 'sold',
      settleTxid: SETTLE_TXID,
      saleSats: PRICE,
      settleBlock: { height: 838_656, time: 1_712_783_853 },
    });
  });

  it('is `spent` without a price for an unmatched spend, and has no block while unconfirmed', () => {
    expect(settleClosure({ ...settleIo(), confirmation: null }, null)).toEqual({
      reason: 'spent',
      settleTxid: SETTLE_TXID,
      saleSats: null,
      settleBlock: null,
    });
  });
});

describe('confirmArchivedSettles', () => {
  it('records the block of a settle tx that has confirmed and leaves the others for the next run', async () => {
    const pendingTxids = ['aa'.repeat(32), 'bb'.repeat(32), 'cc'.repeat(32), 'dd'.repeat(32)];
    const store = {
      unconfirmedSettleTxids: jest.fn().mockResolvedValue(pendingTxids),
      recordSettleBlock: jest.fn().mockResolvedValue(undefined),
    };
    const electrs = {
      getTxIo: jest.fn()
        .mockResolvedValueOnce({ ...settleIo(), txid: pendingTxids[0] })
        .mockResolvedValueOnce({ ...settleIo(), txid: pendingTxids[1], confirmation: null })
        .mockResolvedValueOnce('unknown')
        .mockResolvedValueOnce('not-found'),
    };
    expect(await confirmArchivedSettles(store, electrs)).toBe(1);
    expect(store.recordSettleBlock.mock.calls).toEqual([[pendingTxids[0], { height: 838_656, time: 1_712_783_853 }]]);
  });
});
