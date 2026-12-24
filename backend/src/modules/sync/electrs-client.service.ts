import { request as httpRequest } from 'node:http';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const FETCH_TIMEOUT_MS = 15_000;

/**
 * Esplora `/tx/<txid>/outspend/<vout>` response. `spent=false` when
 * the outpoint is still spendable; `spent=true` when it's been
 * consumed by a later tx.
 */
export interface OutspendStatus {
  spent: boolean;
}

/**
 * Tri-state result of an outpoint lookup:
 *
 *   'spent'   — electrs knows this txid AND the vout is spent OR the
 *               txid is unknown to electrs (never broadcast / orphaned
 *               by a deep reorg). Both cases mean the buyer's PSBT
 *               input is unbroadcastable; POST-time validation treats
 *               these identically.
 *
 *   'unspent' — electrs knows the txid AND the vout is still spendable.
 *
 *   'unknown' — electrs returned an error that isn't 404: 5xx, network
 *               failure, malformed JSON, unexpected response shape.
 *               Callers use this as a fail-safe: don't mutate on
 *               'unknown' (a transient electrs blip shouldn't destroy
 *               a legitimate bid or refuse a legitimate POST).
 */
export type OutpointStatus = 'spent' | 'unspent' | 'unknown';

/** What the client reads of an Esplora answer, over HTTP (`fetch`) or the Unix socket. */
interface EsploraResponse {
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/**
 * Client of our Esplora server: rbitcoin in production, electrs on regtest.
 * "electrs" in names, log lines and comments of this backend stands for
 * whichever of the two answers. Consumers:
 *
 *   - `BidsArchiver` / `AsksArchiver` — read how an order's
 *     outpoints were spent (`getSpendingTx`, `getTxIo`) and the tip
 *     (`getTipHeight`), and move an order to the archive only on a
 *     spend with `ORDERBOOK_CLOSE_CONFIRMATIONS` confirmations.
 *
 *   - `BidsService.create` — POST-time validation. Rejects a fresh bid
 *     whose buyer inputs reference outpoints electrs treats as 'spent'
 *     (phantom txid → 404 → 'spent', OR real txid whose vout was
 *     already consumed → outspend true → 'spent'). A made-up funding
 *     txid never enters the orderbook, so the archiver never has to
 *     wait on a funding tx that cannot be mined.
 *
 * Upstream endpoint is Esplora's standard REST surface (Blockstream
 * spec), reached at `ELECTRS_API_URL`, or over the Unix socket at
 * `ELECTRS_SOCKET_PATH` when set.
 */
@Injectable()
export class ElectrsClientService {
  private readonly logger = new Logger(ElectrsClientService.name);
  private readonly baseUrl: string | undefined;
  private readonly socketPath: string | undefined;

  constructor(configService: ConfigService) {
    this.socketPath = configService.get<string>('ELECTRS_SOCKET_PATH') || undefined;
    // The env validation requires one of the two; the URL only without a socket.
    this.baseUrl = this.socketPath ? undefined : configService.getOrThrow<string>('ELECTRS_API_URL');
  }

  /**
   * A view of this client that reads each `/tx/<txid>` once and answers every
   * later question about that tx from the same body, so amounts, confirmation
   * and inputs cannot disagree and a tx named twice costs one request. For the
   * length of one post: a failed read is asked again, a body is never renewed.
   */
  readingEachTxOnce(): ElectrsClientService {
    const view = Object.create(this) as ElectrsClientService;
    const bodies = new Map<string, EsploraResponse>();
    view.request = async (path) => {
      const known = bodies.get(path);
      if (known) return known;
      const res = await this.request(path);
      if (!res.ok || !/^\/tx\/[0-9a-f]{64}$/.test(path)) return res;
      const body = await res.text();
      const read: EsploraResponse = {
        status: res.status,
        ok: true,
        json: async () => JSON.parse(body) as unknown,
        text: async () => body,
      };
      bodies.set(path, read);
      return read;
    };
    return view;
  }

  /**
   * GET an Esplora path (`/tx/<txid>`, `/tx/<txid>/outspend/<vout>`). With
   * `ELECTRS_SOCKET_PATH` set, over that Unix socket (rbitcoin's Esplora
   * socket on the production server, routes at the root); otherwise from
   * `ELECTRS_API_URL` over HTTP. Rejects on a transport failure or after
   * `FETCH_TIMEOUT_MS`; every caller maps a rejection to its own 'unknown'.
   */
  private request(path: string): Promise<EsploraResponse> {
    const socketPath = this.socketPath;
    if (!socketPath) {
      return fetch(`${String(this.baseUrl)}${path}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    }
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { socketPath, path, method: 'GET', headers: { Accept: 'application/json', Host: 'localhost' }, timeout: FETCH_TIMEOUT_MS },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const body = Buffer.concat(chunks).toString('utf8');
            resolve({
              status,
              ok: status >= 200 && status < 300,
              json: async () => JSON.parse(body) as unknown,
              text: async () => body,
            });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`timed out after ${FETCH_TIMEOUT_MS} ms`)));
      req.on('error', reject);
      req.end();
    });
  }

  /**
   * Preferred entry point. See `OutpointStatus` for the tri-state
   * semantics. A txid electrs never saw is a phantom and unspendable, so
   * it collapses into `'spent'`. rbitcoin's Esplora signals that with a
   * `/outspend` 404; electrs answers `{ spent: false }` for an unknown
   * txid, so a `{ spent: false }` result is confirmed against a `/tx`
   * existence probe before the outpoint is called spendable.
   */
  async getOutpointStatus(txid: string, vout: number): Promise<OutpointStatus> {
    let res: EsploraResponse;
    try {
      res = await this.request(`/tx/${txid}/outspend/${vout}`);
    } catch (err) {
      this.logger.warn(
        `electrs outspend fetch failed for ${txid}:${vout}: ${err instanceof Error ? err.message : err}`,
      );
      return 'unknown';
    }

    // 404 = txid unknown to electrs (never broadcast / orphaned).
    // Callers treat this identically to 'spent' — the outpoint is
    // unspendable in both cases, so POST-time validation rejects the
    // submission.
    if (res.status === 404) return 'spent';

    if (!res.ok) {
      this.logger.warn(`electrs outspend returned ${res.status} for ${txid}:${vout}`);
      return 'unknown';
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
      this.logger.warn(
        `electrs outspend malformed JSON for ${txid}:${vout}: ${err instanceof Error ? err.message : err}`,
      );
      return 'unknown';
    }

    if (
      typeof body === 'object' &&
      body !== null &&
      'spent' in body &&
      typeof (body as OutspendStatus).spent === 'boolean'
    ) {
      if ((body as OutspendStatus).spent) return 'spent';
      // `/outspend` answers `{ spent: false }` even for a txid electrs has
      // never seen (verified against electrs: /tx/<phantom>/outspend
      // -> 200 {spent:false}, but /tx/<phantom> -> 404). So `{ spent: false }`
      // alone can't tell a real unspent UTXO from a phantom outpoint an
      // attacker fabricated. Confirm the txid exists before calling the
      // outpoint spendable; a missing txid is unspendable, i.e. 'spent'.
      const exists = await this.txExists(txid);
      if (exists === 'missing') return 'spent';
      if (exists === 'unknown') return 'unknown';
      return 'unspent';
    }
    this.logger.warn(`electrs outspend unexpected shape for ${txid}:${vout}: ${JSON.stringify(body)}`);
    return 'unknown';
  }

  /**
   * GET `/tx/<txid>` with the shared timeout. Returns the response,
   * or the `'unknown'` sentinel on a network / timeout blip so every
   * caller fails safe on transport errors the same way; each caller maps
   * the HTTP status itself, because a 404 means different things to them
   * ('missing' vs 'not-found').
   */
  private async fetchTx(txid: string): Promise<EsploraResponse | 'unknown'> {
    try {
      return await this.request(`/tx/${txid}`);
    } catch (err) {
      this.logger.warn(
        `electrs /tx fetch failed for ${txid}: ${err instanceof Error ? err.message : err}`,
      );
      return 'unknown';
    }
  }

  /**
   * Whether electrs has a record of `txid`: 'exists' (200), 'missing'
   * (404 -> a phantom the caller treats as unspendable), or 'unknown'
   * (5xx / network blip -> fail-safe). Needed because `/outspend` returns
   * `{ spent: false }` for a txid it never saw, so it cannot detect a
   * phantom outpoint on its own.
   */
  private async txExists(txid: string): Promise<'exists' | 'missing' | 'unknown'> {
    const res = await this.fetchTx(txid);
    if (res === 'unknown') return 'unknown';
    if (res.status === 404) return 'missing';
    if (!res.ok) {
      this.logger.warn(`electrs /tx returned ${res.status} for ${txid}`);
      return 'unknown';
    }
    return 'exists';
  }

  /**
   * Which tx spent an outpoint. Esplora answers `{"spent":false}` for an
   * unspent outpoint and `{"spent":true,"txid":…,"vin":0,"status":{…}}` for
   * a spent one (captured from api.ordpool.space 2026-11-28 on
   * `484b0fee…e2a2` outputs 0 and 1). Returns:
   *
   *   - `{ spent: true, txid }`: the spending tx, mempool or confirmed.
   *   - `{ spent: false }`: still unspent.
   *   - `'unknown'`: a 5xx / network / shape blip. The archiving archiver
   *     defers the row to its next run rather than record a reason it
   *     could not read.
   */
  async getSpendingTx(txid: string, vout: number): Promise<{ spent: true; txid: string } | { spent: false } | 'unknown'> {
    const body = await this.getJson(`/tx/${txid}/outspend/${vout}`, `outspend ${txid}:${vout}`);
    if (body === 'unknown' || body === 'not-found') return 'unknown';
    const b = body as { spent?: unknown; txid?: unknown };
    if (b.spent === false) return { spent: false };
    if (b.spent === true && typeof b.txid === 'string' && /^[0-9a-f]{64}$/.test(b.txid)) {
      return { spent: true, txid: b.txid };
    }
    this.logger.warn(`electrs outspend unexpected shape for ${txid}:${vout}: ${JSON.stringify(body)}`);
    return 'unknown';
  }

  /**
   * The inputs, outputs and confirmation of a tx, reduced to what settlement
   * matching reads. Fields come from Esplora's `/tx/<txid>` (`vin[].txid`,
   * `vin[].vout`, `vin[].prevout.value`, `vout[].scriptpubkey`,
   * `vout[].scriptpubkey_address`, `vout[].value`, `status`); an OP_RETURN
   * output has no address, so `address` is null there. `'not-found'` for a txid
   * electrs does not know, `'unknown'` for a blip or an unexpected shape.
   */
  async getTxIo(txid: string): Promise<TxIo | 'not-found' | 'unknown'> {
    const body = await this.getJson(`/tx/${txid}`, `/tx ${txid}`);
    if (body === 'unknown' || body === 'not-found') return body;
    const parsed = parseTxIo(body);
    if (!parsed) {
      this.logger.warn(`electrs /tx unexpected shape for ${txid}`);
      return 'unknown';
    }
    return parsed;
  }

  /** GET a JSON body; `'not-found'` on 404, `'unknown'` on any other failure. */
  private async getJson(path: string, label: string): Promise<unknown> {
    let res: EsploraResponse;
    try {
      res = await this.request(path);
    } catch (err) {
      this.logger.warn(`electrs ${label} fetch failed: ${err instanceof Error ? err.message : err}`);
      return 'unknown';
    }
    if (res.status === 404) return 'not-found';
    if (!res.ok) {
      this.logger.warn(`electrs ${label} returned ${res.status}`);
      return 'unknown';
    }
    try {
      return await res.json();
    } catch (err) {
      this.logger.warn(`electrs ${label} malformed JSON: ${err instanceof Error ? err.message : err}`);
      return 'unknown';
    }
  }

  /**
   * Height of the best block, from Esplora's `/blocks/tip/height` (a plain
   * number). `'unknown'` on any failure or an answer that is not a height;
   * an archiver then closes nothing that run, because it cannot count
   * confirmations.
   */
  async getTipHeight(): Promise<number | 'unknown'> {
    let res: EsploraResponse;
    try {
      res = await this.request('/blocks/tip/height');
    } catch (err) {
      this.logger.warn(`electrs tip height fetch failed: ${err instanceof Error ? err.message : err}`);
      return 'unknown';
    }
    if (!res.ok) {
      this.logger.warn(`electrs tip height returned ${res.status}`);
      return 'unknown';
    }
    const height = Number((await res.text()).trim());
    if (!Number.isSafeInteger(height) || height < 0) {
      this.logger.warn('electrs tip height is not a block height');
      return 'unknown';
    }
    return height;
  }

  /**
   * Legacy boolean form. Kept as a thin wrapper for callers that
   * don't need to distinguish 'spent' from 'unknown'. New callers
   * should use `getOutpointStatus` directly.
   */
  async isOutpointSpent(txid: string, vout: number): Promise<boolean> {
    return (await this.getOutpointStatus(txid, vout)) === 'spent';
  }

  /**
   * Read a prevout's scriptPubKey and value from `/tx/<txid>`.
   *
   * The bid signature verification needs the TRUE prevout of every
   * input (script + amount) to recompute the sighash and check the buyer's
   * signatures cryptographically — the PSBT's own `witnessUtxo` is
   * attacker-controlled and must never be trusted for that. Returns:
   *
   *   - `{ script, amountSats }` — the on-chain prevout.
   *   - `'not-found'` — txid unknown to electrs (phantom) or vout out of
   *     range. The outpoint is unspendable; the caller rejects the bid.
   *   - `'unknown'` — a 5xx / network / parse blip. The caller fails CLOSED
   *     for the signature gate (a bid that cannot be verified is not
   *     accepted), unlike the spend-status check which tolerates a blip.
   */
  async getPrevout(
    txid: string,
    vout: number,
  ): Promise<{ script: Uint8Array; amountSats: number } | 'not-found' | 'unknown'> {
    const res = await this.fetchTx(txid);
    if (res === 'unknown') return 'unknown';
    if (res.status === 404) return 'not-found';
    if (!res.ok) {
      this.logger.warn(`electrs /tx returned ${res.status} for ${txid}`);
      return 'unknown';
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
      this.logger.warn(`electrs /tx malformed JSON for ${txid}: ${err instanceof Error ? err.message : err}`);
      return 'unknown';
    }
    const vouts = (body as { vout?: unknown }).vout;
    if (!Array.isArray(vouts) || vout < 0 || vout >= vouts.length) return 'not-found';
    const out = vouts[vout] as { scriptpubkey?: unknown; value?: unknown };
    if (typeof out?.scriptpubkey !== 'string' || typeof out?.value !== 'number') {
      this.logger.warn(`electrs /tx vout ${vout} unexpected shape for ${txid}`);
      return 'unknown';
    }
    let script: Uint8Array;
    try {
      script = hexToBytes(out.scriptpubkey);
    } catch {
      return 'unknown';
    }
    return { script, amountSats: out.value };
  }
}

/** A tx's inputs (with prevout value), outputs and confirmation, as settlement matching reads them. */
export interface TxIo {
  txid: string;
  vin: { txid: string; vout: number; prevoutValue: number }[];
  vout: { scriptpubkey: string; address: string | null; value: number }[];
  /**
   * The block that confirmed the tx (`status.block_height`, `status.block_time`
   * in unix seconds), or null while it is unconfirmed (`status: {confirmed:false}`).
   */
  confirmation: { blockHeight: number; blockTime: number } | null;
}

/** Narrow an Esplora `/tx` body to `TxIo`, or null when a field is missing or mistyped. */
export function parseTxIo(body: unknown): TxIo | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as { txid?: unknown; vin?: unknown; vout?: unknown; status?: unknown };
  if (typeof b.txid !== 'string' || !Array.isArray(b.vin) || !Array.isArray(b.vout)) return null;
  const vin: TxIo['vin'] = [];
  for (const raw of b.vin) {
    const i = raw as { txid?: unknown; vout?: unknown; prevout?: { value?: unknown } | null };
    if (typeof i?.txid !== 'string' || typeof i.vout !== 'number' || typeof i.prevout?.value !== 'number') return null;
    vin.push({ txid: i.txid, vout: i.vout, prevoutValue: i.prevout.value });
  }
  const vout: TxIo['vout'] = [];
  for (const raw of b.vout) {
    const o = raw as { scriptpubkey?: unknown; scriptpubkey_address?: unknown; value?: unknown };
    if (typeof o?.scriptpubkey !== 'string' || typeof o.value !== 'number') return null;
    const address = typeof o.scriptpubkey_address === 'string' ? o.scriptpubkey_address : null;
    vout.push({ scriptpubkey: o.scriptpubkey, address, value: o.value });
  }
  const status = b.status as { confirmed?: unknown; block_height?: unknown; block_time?: unknown } | undefined;
  let confirmation: TxIo['confirmation'];
  if (status?.confirmed === false) {
    confirmation = null;
  } else if (status?.confirmed === true && typeof status.block_height === 'number' && typeof status.block_time === 'number') {
    confirmation = { blockHeight: status.block_height, blockTime: status.block_time };
  } else {
    return null;
  }
  return { txid: b.txid, vin, vout, confirmation };
}

/** Decode a hex string to bytes without pulling a dependency. */
function hexToBytes(h: string): Uint8Array {
  if (h.length % 2 !== 0) throw new Error('odd-length hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(h.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error('invalid hex');
    out[i] = byte;
  }
  return out;
}
