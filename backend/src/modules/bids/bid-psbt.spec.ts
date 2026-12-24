/**
 * @test-kind unit
 * Real:   publishablePsbt, @scure/btc-signer, the SDK's validateCat21BidPsbt and verifyBidInputSignatures; bids built and
 *         buyer-signed by the SDK's buildSignedTestBid
 * Faked:  nothing
 * Proves: a bid from the SDK passes through byte for byte; unknown and vendor fields, extended public keys, derivation paths
 *         go, and what is left is the same bid with valid signatures; other bytes throw
 */
import { base64 } from '@scure/base';
import { RawPSBTV0, RawPSBTV2 } from '@scure/btc-signer/psbt';
import { validateCat21BidPsbt, verifyBidInputSignatures } from 'ordpool-sdk/cat21-validation';
import { Network } from 'ordpool-sdk/network';
import {
  TEST_BID_BUYER_ORDINALS_ADDRESS,
  TEST_BID_BUYER_PAYMENT_ADDRESS,
  TEST_BID_SELLER_PAYMENT_ADDRESS,
  buildSignedTestBid,
} from 'ordpool-sdk/testing';

import { publishablePsbt } from './bid-psbt';

const CAT = { txid: 'ab'.repeat(32), vout: 0, value: 3_000 };
const BID = buildSignedTestBid({ sellerUtxo: CAT, priceSats: 21_000 });
/** The generator point, a valid compressed public key. */
const PUBKEY = Uint8Array.from(Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex'));
const DERIVATION = { fingerprint: 0xdeadbeef, path: [0x80000054, 0, 7] };
const NOTE = new Uint8Array(500).fill(0x41);

/** The bid as a wallet might send it: with key origins, a vendor field and an unknown field in every map. */
function withExtras(): Uint8Array {
  const raw = RawPSBTV0.decode(BID.bytes);
  const vendor: [Uint8Array, Uint8Array][] = [[new Uint8Array([1]), NOTE]];
  const unknown: [{ type: number; key: Uint8Array }, Uint8Array][] = [[{ type: 0xf0, key: new Uint8Array([2]) }, NOTE]];
  const extras = { proprietary: vendor, unknown };
  return RawPSBTV0.encode({
    ...raw,
    global: { ...raw.global, ...extras, xpub: [[new Uint8Array(78).fill(4), DERIVATION]] },
    inputs: raw.inputs.map((i) => ({ ...i, ...extras, bip32Derivation: [[PUBKEY, DERIVATION]], tapBip32Derivation: [[PUBKEY.slice(1), { hashes: [], der: DERIVATION }]] })),
    outputs: raw.outputs.map((o) => ({ ...o, ...extras, bip32Derivation: [[PUBKEY, DERIVATION]], tapBip32Derivation: [[PUBKEY.slice(1), { hashes: [], der: DERIVATION }]] })),
  } as never);
}

describe('publishablePsbt', () => {
  it('leaves a bid from the SDK exactly as it is', () => {
    expect(base64.encode(publishablePsbt(BID.bytes))).toBe(BID.base64);
  });

  it('takes a bid with key origins, vendor fields and unknown fields back to the same bid', () => {
    const sent = withExtras();
    expect(sent.length).toBeGreaterThan(BID.bytes.length + 5_000);
    expect(base64.encode(publishablePsbt(sent))).toBe(BID.base64);
  });

  it('what is left is a valid bid with valid signatures', () => {
    const psbt = publishablePsbt(withExtras());
    expect(validateCat21BidPsbt({
      psbt,
      expectedSellerUtxo: { txid: CAT.txid, vout: CAT.vout },
      floorPriceSats: 0,
      expectedSellerPaymentAddress: TEST_BID_SELLER_PAYMENT_ADDRESS as never,
      expectedBuyerReceiveAddress: TEST_BID_BUYER_ORDINALS_ADDRESS as never,
      expectedBuyerChangeAddress: TEST_BID_BUYER_PAYMENT_ADDRESS as never,
      expectedExactPrice: 21_000,
      network: Network.Mainnet,
    })).toMatchObject({ ok: true });
    expect(verifyBidInputSignatures(psbt, BID.prevouts)).toMatchObject({ ok: true });
  });

  it('cleans a version 2 PSBT the same way and keeps its version', () => {
    const { global, inputs, outputs } = RawPSBTV0.decode(BID.bytes);
    const tx = global.unsignedTx!;
    const raw = {
      global: { version: 2, txVersion: tx.version, fallbackLocktime: tx.lockTime, inputCount: inputs.length, outputCount: outputs.length },
      inputs: inputs.map((i, n) => ({ ...i, txid: tx.inputs[n].txid, index: tx.inputs[n].index, sequence: tx.inputs[n].sequence })),
      outputs: outputs.map((o, n) => ({ ...o, ...tx.outputs[n] })),
    };
    const v2 = RawPSBTV2.encode(raw as never);
    const sent = RawPSBTV2.encode({ ...raw, inputs: raw.inputs.map((i) => ({ ...i, proprietary: [[new Uint8Array([1]), NOTE]] })) } as never);
    expect(sent.length).toBeGreaterThan(v2.length + 900);
    expect(base64.encode(publishablePsbt(sent))).toBe(base64.encode(v2));
  });

  it('throws for bytes that are no PSBT', () => {
    expect(() => publishablePsbt(new Uint8Array([0, 1, 2, 3]))).toThrow();
  });
});
