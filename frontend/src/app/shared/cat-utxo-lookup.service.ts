import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { catchError, forkJoin, map, Observable, of, switchMap } from 'rxjs';
import { hex } from '@scure/base';
import { BidTargetCat, Cat21Holding, CatOutpoint, catIdOfCat21OrdKey, parseCatId, type CatId } from 'ordpool-sdk';

import { cat21Config } from './sdk-tokens';

import { ApiService } from './cat21-api/api/api.service';
import { esploraApiBase } from './esplora-base';
import { OrdApiService, OrdInscriptionResponse, OrdOutputResponse } from './ord-api.service';

/**
 * Esplora's `/tx/<txid>` response shape (subset). The `vout` array
 * carries the scriptPubKey hex + the decoded address per output.
 * We only consume the entry at the cat's vout for the cross-check.
 */
interface EsploraTxResponse {
  txid: string;
  vout: {
    scriptpubkey: string;
    scriptpubkey_address?: string;
    value: number;
  }[];
}

/**
 * The holding at a given outpoint, or null. Shared by the transfer and
 * accept-bid deep-link gates: a `?catTxid/catVout` link is untrusted input,
 * so each surface only acts on a cat the wallet demonstrably holds (fail closed
 * while holdings load), never the outpoint the link merely asserted.
 */
export function findHoldingAtOutpoint(
  holdings: readonly Cat21Holding[],
  outpoint: { txid: string; vout: number } | null,
): Cat21Holding | null {
  if (!outpoint) return null;
  return holdings.find((h) => h.txid === outpoint.txid && h.vout === outpoint.vout) ?? null;
}

/**
 * Translates from "user-visible cat identity" (a cat number) to the
 * orchestrator-required `Cat21Holding` / `BidTargetCat` shape that
 * carries the cat's CURRENT on-chain location. Backed by cat21-ord's
 * `/inscription/<id>` and `/output/<outpoint>` endpoints.
 *
 * Two flows:
 *
 * 1. **`getMyHoldings(ordinalsAddress)`**, for the connected user's
 *    own cats (transfer + seller-side accept-bid pages). Pulls the
 *    cat numbers + inscription IDs from the existing `OrdAddressResponse`,
 *    then expands each into a holding by querying the inscription's
 *    current satpoint.
 *
 * 2. **`getTargetByNumber(catNumber)`**, for the place-bid page,
 *    where the buyer types a number and we look up the seller's
 *    on-chain state. Returns the cat's current outpoint + scriptPubKey
 *    + owning address.
 *
 * Both flows read the cat's ACTUAL UTXO value from electrs (our own
 * Bitcoin Core node, the authority for the amount a signature commits
 * to). We never assume 546: a cat is defined by nLockTime=21 + sat
 * tracking and rides the first sat of the first output per ordinal
 * theory, so its UTXO can be ANY size a minter chose. 546 sats is only
 * the OUTPUT size the SDK/wallet creates when it moves a cat (a handy
 * cross-address dust floor), never a constraint on the cat INPUT. The
 * SDK transfer/bid builder uses whatever real value we pass, so a cat
 * on any UTXO size transfers/bids correctly; a wrong (assumed) value
 * would sign over the wrong amount and fail at broadcast (script-verify).
 */
@Injectable({ providedIn: 'root' })
export class CatUtxoLookupService {
  private ordApi = inject(OrdApiService);
  private cat21Api = inject(ApiService);
  private http = inject(HttpClient);

  // Electrs (esplora) base, derived from the SDK's `cat21Config.mempoolApiUrl`
  //, the single URL source the app already provides (and the regtest harness
  // patches to the local electrs shim). Using it here keeps every esplora call
  // on the same host the SDK uses, instead of a parallel `environment` value.
  private readonly esploraApi = esploraApiBase(inject(cat21Config));

  /**
   * For each cat at the supplied ordinals address (typically the
   * connected wallet's), returns the cat's current UTXO outpoint
   * ready to drive the transfer or accept-bid orchestrators.
   *
   * One ord round-trip for the address ask + one per cat for the
   * inscription's satpoint. For typical wallets holding < 50 cats the
   * fan-out is fine; for whale wallets the consumer should paginate
   * (out of scope here).
   */
  getMyHoldings(ordinalsAddress: string): Observable<Cat21Holding[]> {
    return this.ordApi.getAddress(ordinalsAddress).pipe(
      switchMap((addressInfo) => {
        if (!addressInfo.cats || addressInfo.cats.length === 0) {
          return of([] as Cat21Holding[]);
        }
        // Derive the cat number from the inscription's own
        // /inscription/<id> response (`insc.number`) rather than
        // positional-pairing against addressInfo.cat_numbers[i]. In
        // cat21-ord mode the inscription index only contains cats, so
        // inscription number == cat number by construction. Pairing by
        // index breaks silently if ord ever changes the order of one
        // array vs the other (e.g. sorts cats by satpoint but keeps
        // cat_numbers numeric); pulling number and satpoint from the
        // same per-inscription round-trip removes that coupling.
        // cat21-ord lists the address's cats by its key; the cat id is the
        // mint txid behind it (SDK `catIdOfCat21OrdKey`, which throws on any
        // other shape, so a malformed answer fails this cat, not the list).
        const lookups = addressInfo.cats.map((key) => of(key).pipe(
          map((k) => catIdOfCat21OrdKey(k)),
          switchMap((catId) => this.ordApi.getCat(catId).pipe(
            switchMap<OrdInscriptionResponse, Observable<Cat21Holding | null>>((insc) => {
              const parsed = parseSatpoint(insc.satpoint);
              if (!parsed) return of(null);
              // Read the cat UTXO's ACTUAL value from electrs, never
              // assume 546 (that is mint OUTPUT postage, not a constraint
              // on the cat input). The SDK builder uses the real value, so
              // a cat on any UTXO size transfers correctly.
              return this.fetchEsploraTx(parsed.txid).pipe(
                map<EsploraTxResponse, Cat21Holding | null>((tx) => {
                  const out = tx.vout?.[parsed.vout];
                  if (!out) return null;
                  return {
                    catNumber: insc.number,
                    txid: parsed.txid,
                    vout: parsed.vout,
                    value: out.value,
                    catId,
                  };
                }),
              );
            }),
          )),
            // One cat's lookup failing (an ord or electrs hiccup on a single
            // inscription/tx) drops THAT cat to null, so the picker still shows
            // the cats whose lookups succeeded instead of emptying the whole
            // list on a partial failure.
            catchError(() => of(null as Cat21Holding | null)),
          ),
        );
        return forkJoin(lookups).pipe(
          map((holdings) => holdings.filter((h): h is Cat21Holding => h !== null)),
        );
      }),
    );
  }

  /**
   * The id (mint txid) of the cat with this number, by our own indexer; null
   * when no cat has the number (404, or 400 for one no cat can have). A lookup that fails is an error: it says
   * nothing about whether the cat exists.
   */
  getCatIdByNumber(catNumber: number): Observable<CatId | null> {
    return this.cat21Api.catsControllerGetCatByNumber(catNumber).pipe(
      map(({ txHash }) => parseCatId(txHash.toLowerCase())),
      catchError((err: unknown) => {
        if (err instanceof HttpErrorResponse && (err.status === 404 || err.status === 400)) return of(null);
        throw err;
      }),
    );
  }

  /**
   * Look up a cat by its number for the buyer-side place-bid flow.
   * Returns the orchestrator-ready `BidTargetCat` (txid, vout,
   * value, scriptPubKey) plus the seller's current owning address so
   * the place-bid page can pre-fill the seller-payment-address input.
   *
   * **Trust model (audit C1):** the cat's current location and
   * scriptPubKey are sourced from `ord.cat21.space` AND verified
   * against electrs (`api.ordpool.space/api/tx/<txid>`). If the two
   * oracles disagree on scriptPubKey or owning address for the same
   * outpoint, the lookup fails closed (returns null). Electrs lives
   * in a separate trust domain from ord-proxy (electrs = our own
   * Bitcoin Core indexer; ord-proxy = scrape of ordinals.com), so a
   * compromise of one does not silently affect the other.
   *
   * `null` here means "resolved but rejected" (cat not found, at
   * OP_RETURN, an oracle mismatch, or a mint that ord knows under another
   * number than the one asked for). A transport/network error on any
   * of the round-trips PROPAGATES instead (the observable errors), so
   * the place-bid page can distinguish "no such offerable cat" from
   * "couldn't reach the indexers, retry" rather than mislabelling an
   * outage as a missing cat.
   *
   * Four round-trips: indexer for cat number → mint txHash;
   * ord for inscription → current satpoint; ord for output →
   * scriptPubKey + owning address; electrs for the same tx → vout
   * scriptpubkey + address.
   */
  getTargetByNumber(catNumber: number): Observable<{
    target: BidTargetCat;
    sellerAddress: string;
  } | null> {
    return this.cat21Api.catsControllerGetCatByNumber(catNumber).pipe(
      switchMap<{ txHash: string }, Observable<{ target: BidTargetCat; sellerAddress: string } | null>>(
        (catDto) => this.getTargetByMintTx(catNumber, catDto.txHash),
      ),
    );
  }

  /**
   * `getTargetByNumber` from the second round-trip on, for a caller that
   * already holds the cat's mint `txHash` (the cat page loads the cat for
   * its own display, so asking the indexer again would fetch the same
   * answer twice). Same trust model and the same `null` / error contract.
   */
  getTargetByMintTx(catNumber: number, txHash: string): Observable<{
    target: BidTargetCat;
    sellerAddress: string;
  } | null> {
    return this.ordApi.getCat(parseCatId(txHash.toLowerCase())).pipe(
      switchMap<OrdInscriptionResponse, Observable<{ target: BidTargetCat; sellerAddress: string } | null>>((insc) => {
        // The number is what the person asked for, the mint what the indexer
        // named for it: ord has to know the two as one cat.
        if (insc.number !== catNumber) return of(null);
        if (!insc.address) return of(null);
        const parsed = parseSatpoint(insc.satpoint);
        if (!parsed) return of(null);
        const sellerAddress = insc.address;
        const outpoint = `${parsed.txid}:${parsed.vout}`;
        // Two parallel oracle queries.
        return forkJoin({
          ord: this.ordApi.getOutput(outpoint),
          esplora: this.fetchEsploraTx(parsed.txid),
        }).pipe(
          map<{ ord: OrdOutputResponse; esplora: EsploraTxResponse }, { target: BidTargetCat; sellerAddress: string } | null>((sources) => {
            const ord = sources.ord;
            if (!ord.script_pubkey) return null;
            const esploraOut = sources.esplora.vout?.[parsed.vout];
            if (!esploraOut) return null;
            // Cross-check: scriptPubKey bytes must match between the
            // two oracles. Without this gate a compromised ord-proxy
            // could substitute attacker bytes for the buyer to sign
            // against. Esplora is our own electrs, independent trust.
            const ordScriptLower = ord.script_pubkey.toLowerCase();
            const esploraScriptLower = esploraOut.scriptpubkey.toLowerCase();
            if (ordScriptLower !== esploraScriptLower) return null;
            // Cross-check the owning address too when esplora can
            // decode it (some script types don't yield an address;
            // skip the address check in those cases, the script
            // bytes match is the load-bearing assertion).
            if (
              esploraOut.scriptpubkey_address
              && esploraOut.scriptpubkey_address !== sellerAddress
            ) {
              return null;
            }
            let scriptBytes: Uint8Array;
            try {
              scriptBytes = hex.decode(ordScriptLower);
            } catch {
              return null;
            }
            return {
              target: {
                catNumber,
                txid: parsed.txid,
                vout: parsed.vout,
                // The cat UTXO's ACTUAL value from electrs (already
                // fetched + cross-checked on scriptPubKey above). The
                // seller signs this input over this amount, so it must
                // be the real value, never an assumed 546.
                value: esploraOut.value,
                scriptPubKey: scriptBytes,
              },
              sellerAddress,
            };
          }),
        );
      }),
    );
  }

  /**
   * Resolve a single cat outpoint (from an untrusted deep-link
   * `?catTxid=&catVout=`) into the coin with its value, but
   * only when the outpoint is demonstrably held by `ownerAddress` (the
   * connected wallet's ordinals address). The UTXO's REAL value and its
   * owning scriptPubKey address both come from electrs, our Bitcoin Core
   * node, the authority on which address an output pays, and reachable the
   * moment the tx is in the mempool. That makes this the ownership proof
   * for the deep-link path: ord's per-address inscription index lags the
   * chain (a just-minted cat is not in it yet), so a holdings-index gate
   * would wrongly reject a cat the wallet verifiably holds.
   *
   * A spent outpoint still resolves: electrs shows a transaction's outputs
   * for ever. Whether the coin is spent is the caller's question to the SDK's
   * coin read (`UtxoContentScanner.inspectCatUtxo`).
   *
   * Returns null when the tx / vout can't be found, OR when the outpoint is
   * held by a DIFFERENT address than `ownerAddress`, fail closed, so an
   * attacker-crafted link to someone else's cat never becomes the transfer
   * target. A lookup that fails is an error: it says nothing about who holds
   * the coin. Which cat sits on it is not known here: the SDK's coin read says so.
   */
  getOwnedHoldingByOutpoint(
    txid: string,
    vout: number,
    ownerAddress: string,
  ): Observable<(CatOutpoint & { value: number }) | null> {
    return this.fetchEsploraTx(txid).pipe(
      map<EsploraTxResponse, (CatOutpoint & { value: number }) | null>((tx) => {
        const out = tx.vout?.[vout];
        if (!out) return null;
        // Fail closed on ownership: the outpoint must sit on the connected
        // wallet's own ordinals address. electrs omits the address field for
        // non-standard scripts; a missing address is treated as not-owned.
        if (out.scriptpubkey_address !== ownerAddress) return null;
        return { txid, vout, value: out.value };
      }),
      catchError((err: unknown) => {
        if (err instanceof HttpErrorResponse && err.status === 404) return of(null);
        throw err;
      }),
    );
  }

  private fetchEsploraTx(txid: string): Observable<EsploraTxResponse> {
    return this.http.get<EsploraTxResponse>(
      `${this.esploraApi}/tx/${txid}`,
      { headers: { Accept: 'application/json' } },
    );
  }
}

/**
 * Bitcoin's `vout` field is a uint32. Cap the parsed value here so a
 * satpoint with `vout=999999999999` doesn't slip past Number.parseInt's
 * silent precision loss and poison the orchestrator's PSBT builder.
 * Audit finding L1.
 */
const MAX_VOUT = 0xffffffff;

function parseSatpoint(satpoint: string): { txid: string; vout: number } | null {
  // Satpoint is "txid:vout:offset", offset is always 0 for CAT-21 per FIFO,
  // we don't validate it here, only extract the outpoint.
  const m = satpoint.match(/^([0-9a-fA-F]{64}):(\d+):\d+$/);
  if (!m) return null;
  const vout = Number.parseInt(m[2], 10);
  if (!Number.isFinite(vout) || vout < 0 || vout > MAX_VOUT) return null;
  return { txid: m[1].toLowerCase(), vout };
}
