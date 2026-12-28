/**
 * Regtest outputs whose sat carries more than one asset, built on the chain
 * the way our own architecture builds them (ordpool-sdk e2e/chain/
 * sat-unit.chain.spec.ts is the reference):
 *
 * - `bonus-cat`: a cat minted to a throwaway key, then transferred with the
 *   SDK (lockTime 21) to the recipient. The transfer mints a bonus cat onto
 *   the first sat of output 0, the sat the moved cat rides: two cats, one sat.
 * - `inscription`: an SDK inscribe (reveal lockTime 21) to the recipient. ord
 *   indexes the inscription and cat21-ord a cat, both on the first sat of the
 *   reveal's output 0.
 * - `other-sat`: a cat and an inscribed coin merged by a lockTime-0 tx into one
 *   output for the recipient: the cat at offset 0, the inscription at offset
 *   546. Two sats, which the SDK refuses to move.
 * - `second-cat`: two cats merged the same way: one cat at offset 0, the other
 *   at offset 546. Two cats on two sats, which the SDK refuses to move.
 *
 * Everything here is created on the regtest chain and read back from the two
 * indexes (cat21-ord for cats, stock ord for inscriptions); nothing is mocked.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import {
  assetDetailOfClassification,
  classifyOutpoint,
  ContentScanPort,
  createInscribeTransactions,
  executeTransfer,
  inspectCatUtxoViaOrd,
  KnownOrdinalWalletType,
  Network,
  toScureNetwork,
  parseCatId,
} from 'ordpool-sdk/core';
import {
  fundCommonSats,
  fundOrdStockWallet,
  getUtxos,
  mineBlocks,
  ordStockWalletBatch,
  postTx,
  regtestServiceUrls,
  rpc,
  waitForEsploraSync,
  waitForOrdStockSync,
  waitForOrdSync,
  waitForTxConfirmed,
  writeOrdStockFile,
} from 'ordpool-sdk/e2e';
import { seedInscribedCoin, seedListedCat } from './seed-coins';

const NET = Network.Regtest;
const SCURE = toScureNetwork(NET);
const FEE_RATE = 2;
const URLS = regtestServiceUrls();

export type SatUnitKind = 'bonus-cat' | 'inscription' | 'other-sat' | 'second-cat' | 'crowded';

/** Inscriptions on the 'crowded' coin: more than the SDK names one by one, so a sentence counts them. */
export const CROWDED_INSCRIPTIONS = 12;

/** An output with what the two indexes say sits on it. */
export interface SatUnit {
  txid: string;
  vout: number;
  value: number;
  /** Cat numbers on the output (cat21-ord), ascending. */
  catNumbers: number[];
  /** Ord inscription ids on the output (stock ord). */
  inscriptionIds: string[];
  /** The distinct satpoints the cats and inscriptions sit on. */
  satpoints: string[];
  /** The blocks whose first sat, an uncommon one, is on the output (stock ord). */
  uncommonSatBlocks: number[];
}

interface Party {
  priv: Uint8Array;
  pub: Uint8Array;
  xonly: Uint8Array;
  payment: string;
  ordinals: string;
  ordinalsScript: Uint8Array;
}

function party(): Party {
  const priv = secp256k1.utils.randomPrivateKey();
  const pub = secp256k1.getPublicKey(priv, true);
  const xonly = pub.subarray(1, 33);
  const p2tr = btc.p2tr(xonly, undefined, SCURE, true);
  return { priv, pub, xonly, payment: btc.p2wpkh(pub, SCURE).address!, ordinals: p2tr.address!, ordinalsScript: p2tr.script };
}

// The ords index regtest; this lane's fixtures do not count palindromes as rare sats.
const ORD_URLS = { ordApiUrl: URLS.ordStock, cat21OrdApiUrl: URLS.ord, esploraApiUrl: URLS.esplora, contentScan: { network: Network.Regtest as const, rarePalindromes: 'off' as const } };

/**
 * The SDK's content scan for the fixture's own funding coins, from the
 * stateless `classifyOutpoint` (the `UtxoContentScanner` class lives in the
 * browser entry). Fail closed as the scanner is: only an indexed coin with
 * nothing on it is clean; an unindexed one rejects.
 */
const fixtureScan: ContentScanPort = {
  classify: async (outpoint: string) => {
    const c = await classifyOutpoint(outpoint, ORD_URLS);
    if (!c.indexed || !c.rarityChecked) throw new Error(`content of ${outpoint} is unknown`);
    return c.clean ? { verdict: 'clean' } : { verdict: 'has-assets', assets: assetDetailOfClassification(c) };
  },
};

async function ordJson<T>(base: string, path: string): Promise<T> {
  const res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${base}${path} answered ${res.status}`);
  return res.json() as Promise<T>;
}

/** Both ords have indexed the current tip: the SDK reads a cat UTXO from both. */
async function indexesAtTip(): Promise<void> {
  const tip = Number(rpc('getblockcount').trim());
  await waitForOrdSync(tip);
  await waitForOrdStockSync(tip);
}

async function confirm(txid: string): Promise<void> {
  const tip = mineBlocks(1);
  await waitForEsploraSync(tip);
  await waitForTxConfirmed(txid);
  await waitForOrdSync(tip);
  await waitForOrdStockSync(tip);
}

/**
 * The blocks whose first sat lies in `ranges`. Every block before the first
 * halving brings 50 BTC, so its first sat is a multiple of 5e9; ord counts sats
 * with the mainnet halving on regtest too, and is asked about each one.
 */
async function uncommonSatBlocks(ranges: Array<[number, number]>): Promise<number[]> {
  const blocks: number[] = [];
  for (const [start, end] of ranges) {
    for (let sat = Math.ceil(start / 5e9) * 5e9; sat < end; sat += 5e9) {
      const told = await ordJson<{ rarity: string; block: number }>(URLS.ordStock, `/sat/${sat}`);
      if (told.rarity !== 'uncommon') throw new Error(`stock ord calls sat ${sat} ${told.rarity}, expected the uncommon first sat of a block`);
      blocks.push(told.block);
    }
  }
  return blocks;
}

/** What cat21-ord and stock ord say sits on `outpoint`. */
export async function readSatUnit(txid: string, vout: number, value: number): Promise<SatUnit> {
  const outpoint = `${txid}:${vout}`;
  const catOut = await ordJson<{ cats: string[] }>(URLS.ord, `/output/${outpoint}`);
  const ordOut = await ordJson<{ inscriptions: string[]; sat_ranges: Array<[number, number]> }>(URLS.ordStock, `/output/${outpoint}`);
  const cats = await Promise.all(catOut.cats.map((id) => ordJson<{ number: number; satpoint: string }>(URLS.ord, `/inscription/${id}`)));
  const inscriptions = await Promise.all(ordOut.inscriptions.map((id) => ordJson<{ satpoint: string }>(URLS.ordStock, `/inscription/${id}`)));
  return {
    txid,
    vout,
    value,
    catNumbers: cats.map((c) => c.number).sort((a, b) => a - b),
    inscriptionIds: [...ordOut.inscriptions],
    satpoints: [...new Set([...cats.map((c) => c.satpoint), ...inscriptions.map((i) => i.satpoint)])],
    uncommonSatBlocks: await uncommonSatBlocks(ordOut.sat_ranges),
  };
}

function signAll(p: Party, psbt: Uint8Array, indexes: number[]): btc.Transaction {
  const tx = btc.Transaction.fromPSBT(psbt, { allowUnknownInputs: true });
  for (const i of indexes) tx.signIdx(p.priv, i, [btc.SigHash.DEFAULT, btc.SigHash.ALL]);
  return tx;
}

/** A cat plus the bonus cat its lockTime-21 transfer mints onto the same sat, at `recipient`. */
async function seedBonusCatUnit(recipient: string): Promise<SatUnit> {
  const p = party();
  await fundCommonSats(p.payment, 0.01);
  const cat = await seedListedCat({ ordinalsAddress: p.ordinals, valueSats: 546 });
  // The transfer reads the cat UTXO from both ords; wait until both have its block.
  await indexesAtTip();
  const out = await executeTransfer(
    {
      walletType: KnownOrdinalWalletType.cat21wallet,
      network: NET,
      ordinalsPublicKey: p.xonly,
      ordinalsAddress: p.ordinals,
      paymentPublicKey: p.pub,
      paymentAddress: p.payment,
      catUtxo: { txid: cat.txid, vout: cat.vout, value: cat.value },
      // The cat was minted by the transaction its coin sits on.
      expectedCatId: parseCatId(cat.txid),
      recipientAddress: recipient,
      feeRatePerVbyte: FEE_RATE,
    },
    {
      utxos: { spendableUtxos: async (addr: string) => (await getUtxos(addr)).map((u) => ({ txid: u.txid, vout: u.vout, value: u.value })) },
      scan: fixtureScan,
      catUtxoContent: { inspectCatUtxo: (outpoint: string) => inspectCatUtxoViaOrd(outpoint, ORD_URLS) },
      sign: {
        sign: async (psbt: Uint8Array, indexes: 'all' | number[]) => {
          const tx = btc.Transaction.fromPSBT(psbt, { allowUnknownInputs: true });
          const idxs = indexes === 'all' ? Array.from({ length: tx.inputsLength }, (_, i) => i) : indexes;
          const signed = signAll(p, psbt, idxs);
          signed.finalize();
          return { hex: signed.hex, weight: signed.weight };
        },
      },
      broadcast: { broadcast: async (txHex: string) => ({ txid: await postTx(txHex), channel: 'mempool' as const }) },
    },
    { assetSpend: 'refuse' },
  );
  await confirm(out.txid);
  return readSatUnit(out.txid, 0, cat.value);
}

/** An inscription and a cat on one sat (reveal lockTime 21), at `recipient`. */
async function seedInscriptionUnit(recipient: string): Promise<SatUnit> {
  const p = party();
  await fundCommonSats(p.payment, 0.01);
  const [funding] = await getUtxos(p.payment);
  const inscribed = createInscribeTransactions({
    paymentOutput: { txid: funding.txid, vout: funding.vout, value: funding.value, status: { confirmed: true } },
    paymentPublicKey: p.pub,
    paymentAddress: p.payment,
    recipientAddress: recipient,
    body: new TextEncoder().encode(`sat unit ${hex.encode(p.xonly).slice(0, 8)}`),
    contentType: 'text/plain;charset=utf-8',
    feeRatePerVbyte: FEE_RATE,
    network: NET,
  });
  if (btc.Transaction.fromRaw(hex.decode(inscribed.revealHex)).lockTime !== 21) {
    throw new Error('seedInscriptionUnit: the SDK reveal is not lockTime 21, so no cat lands on the inscription sat');
  }
  const commit = signAll(p, inscribed.commitPsbt, [0]);
  commit.finalize();
  await postTx(commit.hex);
  await confirm(inscribed.commitTxid);
  await postTx(inscribed.revealHex);
  await confirm(inscribed.revealTxid);
  const [out] = (await getUtxos(recipient)).filter((u) => u.txid === inscribed.revealTxid && u.vout === 0);
  if (!out) throw new Error(`seedInscriptionUnit: ${inscribed.revealTxid}:0 is not at ${recipient}`);
  return readSatUnit(out.txid, 0, out.value);
}

/**
 * Merges coins of `p`'s ordinals address into output 0 for `recipient` with a
 * lockTime-0 tx (no bonus cat), in the order given: the first one's sats start
 * at offset 0, each next one's right behind. A payment coin pays the fee.
 */
async function mergeCoins(
  p: Party,
  coins: ReadonlyArray<{ txid: string; vout: number; value: number }>,
  recipient: string,
): Promise<SatUnit> {
  const total = coins.reduce((sum, c) => sum + c.value, 0);
  const [fee] = await getUtxos(p.payment);
  const merge = new btc.Transaction({ lockTime: 0 });
  for (const c of coins) {
    merge.addInput({ txid: c.txid, index: c.vout, witnessUtxo: { script: p.ordinalsScript, amount: BigInt(c.value) }, tapInternalKey: p.xonly });
  }
  merge.addInput({ txid: fee.txid, index: fee.vout, witnessUtxo: { script: btc.p2wpkh(p.pub, SCURE).script, amount: BigInt(fee.value) } });
  merge.addOutputAddress(recipient, BigInt(total), SCURE);
  // About 58 vB per taproot input at the lanes' 1 sat/vB floor.
  merge.addOutputAddress(p.payment, BigInt(fee.value - 2_000 - 100 * coins.length), SCURE);
  for (let i = 0; i <= coins.length; i++) merge.signIdx(p.priv, i);
  merge.finalize();
  const txid = await postTx(merge.hex);
  await confirm(txid);
  return readSatUnit(txid, 0, total);
}

/** A cat at offset 0 and an inscription at offset 546 of one output, at `recipient`. */
async function seedOtherSatUnit(recipient: string): Promise<SatUnit> {
  const p = party();
  await fundCommonSats(p.payment, 0.01);
  const cat = await seedListedCat({ ordinalsAddress: p.ordinals, valueSats: 546 });
  const inscribed = await seedInscribedCoin({ address: p.ordinals, valueSats: 546 });
  return mergeCoins(p, [cat, inscribed], recipient);
}

/** A cat at offset 0 and `CROWDED_INSCRIPTIONS` inscriptions behind it, each on its own sat of one output, at `recipient`. */
async function seedCrowdedUnit(recipient: string): Promise<SatUnit> {
  const p = party();
  await fundCommonSats(p.payment, 0.01);
  const cat = await seedListedCat({ ordinalsAddress: p.ordinals, valueSats: 546 });
  const wallet = `crowded-${hex.encode(p.xonly).slice(0, 12)}`;
  // Common sats only: a rare one would leave with the coin and be named too.
  await fundOrdStockWallet(wallet, '2.0', (address, btc) => fundCommonSats(address, Number(btc)));
  const entries = Array.from({ length: CROWDED_INSCRIPTIONS }, (_, i) => {
    const file = `/tmp/${wallet}-${i}.txt`;
    writeOrdStockFile(file, new TextEncoder().encode(`one of ${CROWDED_INSCRIPTIONS} on a cat coin: ${i}`));
    return `  - file: ${file}\n    destination: ${p.ordinals}`;
  });
  const { reveal } = ordStockWalletBatch(wallet, ['mode: separate-outputs', 'postage: 546', 'inscriptions:', ...entries].join('\n'), FEE_RATE);
  await confirm(reveal);
  const inscribed = (await getUtxos(p.ordinals)).filter((u) => u.txid === reveal).sort((a, b) => a.vout - b.vout);
  return mergeCoins(p, [cat, ...inscribed], recipient);
}

/** One cat at offset 0 and another cat at offset 546 of one output, at `recipient`. */
async function seedSecondCatUnit(recipient: string): Promise<SatUnit> {
  const p = party();
  await fundCommonSats(p.payment, 0.01);
  const first = await seedListedCat({ ordinalsAddress: p.ordinals, valueSats: 546 });
  const second = await seedListedCat({ ordinalsAddress: p.ordinals, valueSats: 546 });
  return mergeCoins(p, [first, second], recipient);
}

/** Build an output of `kind` for `recipient` and check it is what its name says. */
export async function seedSatUnit(kind: SatUnitKind, recipient: string): Promise<SatUnit> {
  const unit = kind === 'bonus-cat'
    ? await seedBonusCatUnit(recipient)
    : kind === 'inscription'
      ? await seedInscriptionUnit(recipient)
      : kind === 'second-cat'
        ? await seedSecondCatUnit(recipient)
        : kind === 'crowded'
          ? await seedCrowdedUnit(recipient)
          : await seedOtherSatUnit(recipient);
  // An SDK inscribe mints a cat with the commit tx too (lockTime 21), and the
  // reveal carries it onto the inscription's sat beside its own: at least one
  // cat there, often two. Every kind fixes the inscription count and the sats.
  const expected = { 'bonus-cat': { cats: 2, inscriptions: 0, sats: 1 }, inscription: { cats: 1, inscriptions: 1, sats: 1 }, 'other-sat': { cats: 1, inscriptions: 1, sats: 2 }, 'second-cat': { cats: 2, inscriptions: 0, sats: 2 }, crowded: { cats: 1, inscriptions: CROWDED_INSCRIPTIONS, sats: CROWDED_INSCRIPTIONS + 1 } }[kind];
  const catsOk = kind === 'inscription' ? unit.catNumbers.length >= expected.cats : unit.catNumbers.length === expected.cats;
  if (!catsOk || unit.inscriptionIds.length !== expected.inscriptions || unit.satpoints.length !== expected.sats) {
    throw new Error(`seedSatUnit(${kind}): expected ${JSON.stringify(expected)}, the indexes report ${JSON.stringify(unit)}`);
  }
  return unit;
}
