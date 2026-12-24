import { RawPSBTV0, RawPSBTV2 } from '@scure/btc-signer/psbt';

type KeyMap = Record<string, unknown>;

/**
 * What a published bid does not carry: fields the PSBT standard does not
 * define, vendor fields, and where the wallet's keys come from (extended public
 * keys, fingerprints and derivation paths). None of them takes part in a
 * signature, a script or the sighash, so the bid settles the same without them.
 */
const DROPPED_FIELDS = ['unknown', 'proprietary', 'xpub', 'bip32Derivation', 'tapBip32Derivation'];

function withoutDropped<T extends KeyMap>(map: T): T {
  return Object.fromEntries(Object.entries(map).filter(([name]) => !DROPPED_FIELDS.includes(name))) as T;
}

/**
 * The PSBT a bid is checked, stored and published as: every field that belongs
 * to the transaction, its scripts and its signatures, without
 * `DROPPED_FIELDS`. Throws for bytes that are no PSBT.
 */
export function publishablePsbt(psbt: Uint8Array): Uint8Array {
  let v0: ReturnType<typeof RawPSBTV0.decode>;
  try {
    v0 = RawPSBTV0.decode(psbt);
  } catch (v0Error) {
    let v2: ReturnType<typeof RawPSBTV2.decode>;
    try {
      v2 = RawPSBTV2.decode(psbt);
    } catch {
      // Version 0 is what wallets write, so its message names the likelier cause.
      throw v0Error;
    }
    return RawPSBTV2.encode({
      ...v2,
      global: withoutDropped(v2.global),
      inputs: v2.inputs.map(withoutDropped),
      outputs: v2.outputs.map(withoutDropped),
    });
  }
  return RawPSBTV0.encode({
    ...v0,
    global: withoutDropped(v0.global),
    inputs: v0.inputs.map(withoutDropped),
    outputs: v0.outputs.map(withoutDropped),
  });
}
