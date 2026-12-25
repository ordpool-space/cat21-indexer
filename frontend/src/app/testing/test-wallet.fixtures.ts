import { beforeEach, jest } from '@jest/globals';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { KnownOrdinalWalletType, TxnOutput, WalletInfo } from 'ordpool-sdk';
import { electrsConfirmedUtxoFixture } from 'ordpool-sdk/testing';

/**
 * A connected wallet whose keys the spec holds, so the SDK orchestrators run
 * for real against it: they derive input scripts from its public keys, and the
 * fake wallet provider below signs with its private keys. Every address is a
 * real mainnet address of those keys.
 */

const PAYMENT_KEY = hex.decode('11'.repeat(32));
const ORDINALS_KEY = hex.decode('12'.repeat(32));

const payment = btc.p2wpkh(secp256k1.getPublicKey(PAYMENT_KEY, true), btc.NETWORK);
const ordinals = btc.p2tr(schnorr.getPublicKey(ORDINALS_KEY), undefined, btc.NETWORK);

export const TEST_PAYMENT_ADDRESS = payment.address!;
export const TEST_ORDINALS_ADDRESS = ordinals.address!;
export const TEST_PAYMENT_PUBLIC_KEY = hex.encode(secp256k1.getPublicKey(PAYMENT_KEY, true));
export const TEST_ORDINALS_PUBLIC_KEY = hex.encode(schnorr.getPublicKey(ORDINALS_KEY));
/** The test wallet's ordinals output script: a cat it holds sits on this. */
export const TEST_ORDINALS_SCRIPT = ordinals.script;

/**
 * Cat21 Wallet, separate payment and ordinals addresses. `over` may replace
 * any field; a replaced address keeps the test keys behind it.
 */
export function testWallet(over: Partial<WalletInfo> = {}): WalletInfo {
  return {
    type: KnownOrdinalWalletType.cat21wallet,
    ordinalsAddress: TEST_ORDINALS_ADDRESS,
    paymentAddress: TEST_PAYMENT_ADDRESS,
    paymentPublicKey: TEST_PAYMENT_PUBLIC_KEY,
    ordinalsPublicKey: TEST_ORDINALS_PUBLIC_KEY,
    signingSupported: true,
    ...over,
  } as WalletInfo;
}

/** Unisat, one address for payments and ordinals (the test payment address). */
export function oneAddressTestWallet(over: Partial<WalletInfo> = {}): WalletInfo {
  return testWallet({
    type: KnownOrdinalWalletType.unisat,
    ordinalsAddress: TEST_PAYMENT_ADDRESS,
    paymentAddress: TEST_PAYMENT_ADDRESS,
    ...over,
  });
}

/** Counts the tests of a spec file. Every file that loads this fixture has its own count. */
let testRun = 0;
beforeEach(() => { testRun++; });

/** The txid of a signed transaction, as a node answers it for the bytes it was sent. */
export function txidOfHex(signedTxHex: string): string {
  return btc.Transaction.fromRaw(hex.decode(signedTxHex), { allowUnknownInputs: true, allowUnknownOutputs: true }).id;
}

/**
 * A txid of this test: the SDK remembers for the whole file which coins were
 * sent, so a coin of one test must not be a coin of the next. `tag` (0..255)
 * makes it distinct within the test. A coin that gets sent is made inside its test,
 * not while the file is read.
 */
export function txidOfThisTest(tag: number): string {
  const name = tag.toString(16).padStart(2, '0');
  return name.repeat(30) + testRun.toString(16).padStart(4, '0');
}

/**
 * A confirmed coin at the test payment address: the confirmed row electrs
 * answers to `GET /address/<a>/utxo` (`electrsConfirmedUtxoFixture`, captured
 * from regtest), with this coin's outpoint and value. Its txid is
 * `txidOfThisTest(tag)`.
 */
export function fundingCoin(value: number, tag: number, vout = 0): TxnOutput {
  return electrsConfirmedUtxoFixture({
    txid: txidOfThisTest(tag),
    vout,
    value,
  });
}

/** What the fake wallet was asked to sign, per request. */
export interface FakeSignRequest {
  method: string;
  signAtIndex: number[];
  network: unknown;
  /** The PSBT the wallet was asked to sign, as hex: what the person approves. */
  hex: string;
}

/**
/**
 * What cat21-wallet's provider rejects with when the person presses Cancel in
 * its signPsbt popup: the JSON-RPC error object, not an Error. Code and
 * message from cat21-wallet apps/extension/src/background/messaging/rpc-methods/sign-psbt.ts
 * (pinned by its tests/specs/rpc-sign-psbt/sign-psbt.spec.ts), the envelope
 * from Leather's RPC; `id` set as the provider echoes it.
 */
export const CAT21_WALLET_USER_REJECTION = {
  jsonrpc: '2.0',
  id: 'fake-request-id',
  error: { code: 4001, message: 'User rejected signing PSBT request' },
} as const;

/** The Cat21 Wallet's answer to a site it does not know as connected (SDK docs/wallet-providers-mapping.md, ERR-06). */
export const CAT21_WALLET_NOT_CONNECTED = {
  jsonrpc: '2.0',
  id: 'fake-request-id',
  error: { code: 16, message: 'Site not connected' },
} as const;

/**
 * The Cat21 Wallet's injected provider (`window.Cat21Provider`), the wallet
 * API the SDK's cat21wallet signer talks to. Signs every `signAtIndex` input
 * with the test key that owns its script and answers `{ result: { hex } }`, as
 * the extension does. `rejectWith` makes the next request fail the way a
 * user's "Cancel" does.
 */
export function installFakeCat21Provider() {
  const requests: FakeSignRequest[] = [];
  let rejection: unknown = null;
  let holding = false;
  const pending: Array<{ sign: () => void; refuse: (err: unknown) => void }> = [];
  const win = window as unknown as { Cat21Provider?: unknown };
  const previous = win.Cat21Provider;

  win.Cat21Provider = {
    isCat21: true,
    request: jest.fn(async (method: string, params?: unknown) => {
      const p = params as { hex: string; signAtIndex: number | number[]; network: unknown };
      const indexes = Array.isArray(p.signAtIndex) ? p.signAtIndex : [p.signAtIndex];
      requests.push({ method, signAtIndex: indexes, network: p.network, hex: p.hex });
      if (rejection !== null) {
        const err = rejection;
        rejection = null;
        throw err;
      }
      if (holding) await new Promise<void>((resolve, reject) => { pending.push({ sign: resolve, refuse: reject }); });
      if (method !== 'signPsbt') throw new Error(`fake Cat21Provider: unsupported method ${method}`);
      const tx = btc.Transaction.fromPSBT(hex.decode(p.hex), { allowUnknownInputs: true, allowUnknownOutputs: true });
      for (const i of indexes) {
        const script = tx.getInput(i).witnessUtxo?.script;
        if (script && hex.encode(script) === hex.encode(ordinals.script)) {
          if (!tx.getInput(i).tapInternalKey) tx.updateInput(i, { tapInternalKey: schnorr.getPublicKey(ORDINALS_KEY) });
          tx.signIdx(ORDINALS_KEY, i, [btc.SigHash.DEFAULT, btc.SigHash.ALL]);
        } else {
          tx.signIdx(PAYMENT_KEY, i, [btc.SigHash.ALL]);
        }
      }
      return { result: { hex: hex.encode(tx.toPSBT()) } };
    }),
  };

  return {
    requests,
    rejectWith(err: unknown): void {
      rejection = err;
    },
    /** From now on every request stays open in the wallet until the returned function signs it, by its order. */
    hold(): (request?: number) => void {
      holding = true;
      return (request = 0) => pending[request].sign();
    },
    /** The wallet answers a held request with `err`. */
    refuseHeld(err: unknown, request = 0): void {
      pending[request].refuse(err);
    },
    restore(): void {
      win.Cat21Provider = previous;
    },
  };
}
