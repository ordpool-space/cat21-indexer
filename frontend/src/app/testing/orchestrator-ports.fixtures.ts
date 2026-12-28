import { jest } from '@jest/globals';
import * as btc from '@scure/btc-signer';
import { hex } from '@scure/base';
import { CAT21_POSTAGE_SATS, CatUtxoContent, InscriptionId, Network, OpenSends, pageQueue, parseCatId, TxChainStatus, TxnOutput, UtxoAssetDetail, UtxoClassification, WalletHistoryStores } from 'ordpool-sdk';

/**
 * The IO ports the SDK orchestrators are constructed with (`getUtxos`, `scan`,
 * `catUtxoContent`, `broadcast`), faked at their boundary so a spec runs the
 * REAL orchestrator: electrs' UTXO list, ord's content verdict per outpoint,
 * what sits on the cat UTXO, and the broadcast answer. Shapes are the SDK's port types (`TxnOutput`, `UtxoClassification`,
 * a txid string). `fundingTopology: 'derive'` is what cat21.space wires.
 */
export interface FakePorts {
  getUtxos: jest.Mock<(paymentAddress: string) => Promise<TxnOutput[]>>;
  scan: { classify: jest.Mock<(outpoint: string) => Promise<UtxoClassification>> };
  catUtxoContent: { inspectCatUtxo: jest.Mock<(outpoint: string) => Promise<CatUtxoContent>> };
  broadcast: jest.Mock<(signedTxHex: string) => Promise<string>>;
  /** What the node says about a transaction; `missing` unless a spec sets it. */
  txStatus: jest.Mock<(txid: string) => Promise<TxChainStatus>>;
  /** The browser's list of signed mints, in memory. */
  history: WalletHistoryStores;
  /** What the page sent and still looks after. */
  openSends: OpenSends;
  network: Network;
  fundingTopology: 'derive';
  /** Replace the coins the next `getUtxos` answers with. */
  setCoins(coins: TxnOutput[]): void;
  /** Content verdict for one outpoint; an Error makes `classify` reject (a failed scan). */
  setVerdict(outpoint: string, verdict: UtxoClassification | Error): void;
  /** What the next cat UTXO read answers for every outpoint; an Error makes it reject. */
  setCatUtxo(content: CatUtxoContent | Error): void;
  /** Hold every `getUtxos` call until `release` (a slow electrs), or make it fail. */
  holdUtxos(): { release(): void; fail(err: Error): void };
  /**
   * Answer the content read of a FUNDING coin (the mint's landing check reads
   * the coin the new cat goes onto) from the same verdict `setVerdict` set,
   * so the two reads of one coin agree: what the verdict names sits on the
   * coin's LAST sat, away from the sat the new cat goes onto; a clean coin
   * carries nothing; a failed scan fails the read too. For a spec about what
   * the coin carries, not about where on it: the landing sat has its own specs.
   */
  answerFundingReadsFromVerdicts(): void;
}

/** A list of signed mints as a browser storage keeps it: JSON text, one writer at a time. */
export function memoryHistory(): WalletHistoryStores {
  let text = '[]';
  return {
    storage: { load: () => JSON.parse(text) as unknown, save: (list) => { text = JSON.stringify(list); }, exclusive: pageQueue() },
    earlier: null,
  };
}

/** The page's open sends for a spec that is not about them: the node they ask gives no answer. */
export function quietOpenSends(): OpenSends {
  const noAnswer = async (): Promise<never> => { throw new Error('no node in this spec'); };
  return new OpenSends(() => ({ txStatus: noAnswer, spenderOf: noAnswer, txHex: noAnswer, sendTransaction: noAnswer, blockHeightOf: noAnswer, tipHeight: noAnswer }));
}

/** An asset-bearing verdict naming one inscription, as ord + cat21-ord report it. */
export function assetsVerdict(detail: Partial<UtxoAssetDetail> = {}): UtxoClassification {
  return {
    verdict: 'has-assets',
    assets: { inscriptionIds: [], runeNames: [], catIds: [], cats: [], catSat: null, rareSat: null, rareSats: [], moreRareSats: false, incomplete: false, runeBalances: null, ...detail },
  };
}

/**
 * A cat UTXO that holds one cat and nothing else, both indexes caught up: the
 * shape the SDK's `inspectCatUtxoViaOrd` answers for it (the SDK's own
 * `oneCatUtxoPort` fixture, which `ordpool-sdk/testing` does not export). The
 * satpoint sits on the inspected outpoint at offset 0, where CAT-21 puts a cat.
 */
export function oneCatUtxo(outpoint: string, catNumber = 1, valueSats = 546): CatUtxoContent {
  return {
    indexed: true,
    spent: false,
    valueSats,
    assets: [{ kind: 'cat', catId: parseCatId('a'.repeat(64)), number: catNumber, satpoint: `${outpoint}:0`, sat: 1_000_000 }],
    runeNames: [],
    runeBalances: null,
    rareSats: [],
    moreRareSats: false,
  };
}

/**
 * What a coin whose verdict is `verdict` holds, everything on the first sat
 * after the new cat's output (`CAT21_POSTAGE_SATS`): the change output's
 * first sat, which returns home on a mint with change. The id is the verdict's as the spec wrote it (specs use
 * placeholders such as 'i'), so it is carried over unparsed.
 */
function contentOfVerdict(outpoint: string, verdict: UtxoClassification): CatUtxoContent {
  const satpoint = `${outpoint}:${CAT21_POSTAGE_SATS}`;
  const assets = typeof verdict === 'string' ? undefined : verdict.assets;
  return {
    indexed: true,
    spent: false,
    assets: [
      ...(assets?.catIds ?? []).map((catId) => ({ kind: 'cat' as const, catId: parseCatId(catId), number: null, satpoint, sat: null })),
      ...(assets?.inscriptionIds ?? []).map((id) => ({ kind: 'inscription' as const, inscriptionId: id as InscriptionId, number: null, satpoint, sat: null })),
    ],
    runeNames: [...(assets?.runeNames ?? [])],
    runeBalances: null,
    rareSats: [],
    moreRareSats: false,
  };
}

export function fakePorts(coins: TxnOutput[] = [], catNumber = 1): FakePorts {
  let current = coins;
  let catUtxo: CatUtxoContent | Error | null = null;
  let fundingFromVerdicts = false;
  const verdicts = new Map<string, UtxoClassification | Error>();
  let gate: Promise<void> | null = null;

  const ports: FakePorts = {
    getUtxos: jest.fn(async (_paymentAddress: string) => {
      if (gate) await gate;
      return current;
    }),
    scan: {
      classify: jest.fn(async (outpoint: string) => {
        const v = verdicts.get(outpoint) ?? 'clean';
        if (v instanceof Error) throw v;
        return v;
      }),
    },
    catUtxoContent: {
      inspectCatUtxo: jest.fn(async (outpoint: string) => {
        if (fundingFromVerdicts) {
          const v = verdicts.get(outpoint) ?? 'clean';
          if (v instanceof Error) throw v;
          const coin = current.find((u) => `${u.txid}:${u.vout}` === outpoint);
          if (!coin) throw new Error(`no such coin in the fake wallet: ${outpoint}`);
          return contentOfVerdict(outpoint, v);
        }
        if (catUtxo instanceof Error) throw catUtxo;
        return catUtxo ?? oneCatUtxo(outpoint, catNumber);
      }),
    },
    // Answers the txid of the transaction it was handed, as electrs' POST /tx does.
    broadcast: jest.fn(async (signedTxHex: string) => btc.Transaction.fromRaw(hex.decode(signedTxHex), { allowUnknownOutputs: true }).id),
    txStatus: jest.fn(async (_txid: string): Promise<TxChainStatus> => 'missing'),
    history: memoryHistory(),
    openSends: quietOpenSends(),
    network: Network.Mainnet,
    fundingTopology: 'derive',
    setCoins(next) {
      current = next;
    },
    setVerdict(outpoint, verdict) {
      verdicts.set(outpoint, verdict);
    },
    setCatUtxo(content) {
      catUtxo = content;
    },
    answerFundingReadsFromVerdicts() {
      fundingFromVerdicts = true;
    },
    holdUtxos() {
      let release!: () => void;
      let fail!: (err: Error) => void;
      gate = new Promise<void>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
      const held = gate;
      return {
        release: () => { release(); if (gate === held) gate = null; },
        fail: (err) => { held.catch(() => undefined); fail(err); if (gate === held) gate = null; },
      };
    },
  };
  return ports;
}
