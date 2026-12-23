import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { cat21OrdFetchReader, cat21OrdKeyOfCat, getCatsAtOutput, type CatId } from 'ordpool-sdk';
import { defer, interval, map, Observable, shareReplay, startWith, switchMap } from 'rxjs';

import { environment } from '../../environments/environment';

/**
 * Cadence for the polled "what cats does this address currently own"
 * stream. Same 30s rhythm as the SDK's pendingMints$ + recommendedFees$
 *, slow enough not to hammer cat21-ord, fast enough that a tx mined
 * during the user's session surfaces without a manual reload.
 */
const ORD_ADDRESS_POLL_MS = 30_000;

export interface OrdCatInfo {
  address: string | null;
}

// cat21-ord sends `cat_numbers` as an `Option`: null without `--index-cat21`
// (cat21-ord `server.rs`). Readers default it to [].
export interface OrdBlockResponse {
  ids: string[];
  cat_numbers: number[] | null;
  more: boolean;
  page_index: number;
}

export interface OrdAddressResponse {
  outputs: string[];
  cats: string[];
  cat_numbers: number[] | null;
  sat_balance: number;
}

// The subset of ord's /sat response we render. cat21.space shows only the
// cat-lore-relevant fields (which cats live here, who holds it, where it is
// now, whether the sat is special), not ord's ordinal-theory position math
// (decimal/degree/percentile/cycle/epoch/period/offset) or its own sat rarity
// (which would collide with our cat-rarity score).
export interface OrdSatResponse {
  address: string | null;
  block: number;
  cat_numbers: number[] | null;
  cats: string[];
  /** Special properties ord assigns to the sat (e.g. uncommon, palindrome, coin). */
  charms: string[];
  /** Base-26 sat name. */
  name: string;
  /** Current location `txid:vout:offset`, the UTXO holding this sat now, or null if ord has no location for it. */
  satpoint: string | null;
}

/**
 * ord's /sat response from the full ord instance (ordFullExplorer). We
 * only read `inscriptions`, the regular inscriptions living on the sat,
 * which the cat-only ord.cat21.space can't report.
 */
export interface OrdFullSatResponse {
  inscriptions: string[];
}

/**
 * Subset of ord's /inscription/<id> response we actually consume. The
 * `satpoint` field is the cat's current location encoded as
 * `txid:vout:offset`, that's the on-chain UTXO holding the cat right
 * now (not the mint outpoint).
 */
export interface OrdInscriptionResponse {
  id: string;
  number: number;
  address: string | null;
  /** `txid:vout:offset`, offset is always `0` for CAT-21 (FIFO). */
  satpoint: string;
  /** Null when ord has no sat for the cat (an unbound cat, or no sat index). */
  sat: number | null;
}

/**
 * Subset of ord's /output/<outpoint> response we consume. `script_pubkey`
 * is hex bytes; `cats` is the inscription IDs at this output.
 */
export interface OrdOutputResponse {
  outpoint: string;
  address: string | null;
  /** scriptPubKey of the output, raw hex bytes. */
  script_pubkey: string;
  cats: string[];
  /** Null for a spent output or one ord has not indexed. */
  sat_ranges: [number, number][] | null;
  /** False while ord has not read the block of the output. */
  indexed: boolean;
}

/**
 * Direct client for ord.cat21.space, fetches live data
 * that is NOT stored in our backend (e.g., current owner).
 */
@Injectable({ providedIn: 'root' })
export class OrdApiService {
  private http = inject(HttpClient);

  getCurrentOwner(catNumber: number): Observable<string | null> {
    return this.http
      .get<OrdCatInfo>(`${environment.ordExplorer}/cat/${catNumber}`, {
        headers: { Accept: 'application/json' },
      })
      .pipe(map((info) => info.address));
  }

  /**
   * One page of a block's cats. ord routes the page as a path segment,
   * `/inscriptions/block/<height>/<page>` (cat21-ord `server.rs`, route
   * `/inscriptions/block/{height}/{page}`); a `?page=` query is ignored and
   * answers page 0. Page 0 uses the bare route.
   */
  getBlock(height: number, page = 0): Observable<OrdBlockResponse> {
    const path = page > 0 ? `${height}/${page}` : `${height}`;
    return this.http.get<OrdBlockResponse>(
      `${environment.ordExplorer}/inscriptions/block/${path}`,
      { headers: { Accept: 'application/json' } },
    );
  }

  getAddress(address: string): Observable<OrdAddressResponse> {
    return this.http.get<OrdAddressResponse>(
      `${environment.ordExplorer}/address/${address}`,
      { headers: { Accept: 'application/json' } },
    );
  }

  /**
   * Polled variant of `getAddress`. Re-fetches the address's confirmed
   * cats every 30s for as long as anyone is subscribed. Mirrors the
   * SDK's pendingMints$ rhythm so the cat21.space dashboard surfaces
   * a freshly-mined cat without the user reloading the page.
   *
   * Shared via `shareReplay({bufferSize:1, refCount:true})` so
   * multiple subscribers (wallet popover + /dashboard/cats gallery)
   * share one polling chain when both render the same address.
   */
  getAddressPolled(address: string): Observable<OrdAddressResponse> {
    return interval(ORD_ADDRESS_POLL_MS).pipe(
      startWith(0),
      switchMap(() => this.getAddress(address)),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
  }

  getSat(sat: number): Observable<OrdSatResponse> {
    return this.http.get<OrdSatResponse>(
      `${environment.ordExplorer}/sat/${sat}`,
      { headers: { Accept: 'application/json' } },
    );
  }

  /**
   * Regular inscriptions living on a sat, from the full ord instance
   * (ord.cat21.space is cat-only and can't answer this). Returns the
   * inscription ids; the sat page renders each preview via
   * `${ordFullExplorer}/preview/<id>` inside a sandboxed iframe.
   */
  getSatInscriptions(sat: number): Observable<string[]> {
    return this.http
      .get<OrdFullSatResponse>(`${environment.ordFullExplorer}/sat/${sat}`, {
        headers: { Accept: 'application/json' },
      })
      .pipe(map((r) => r.inscriptions ?? []));
  }

  /**
   * cat21-ord's record of a cat, by its cat id (the mint txid). cat21-ord
   * keeps cats in ord's inscription tables, so the request path carries its
   * key for the cat (SDK `cat21OrdKeyOfCat`). Returns the cat's CURRENT
   * location via `satpoint = txid:vout:offset`, which is what the transfer
   * and accept-bid flows need (NOT the mint outpoint).
   */
  getCat(catId: CatId): Observable<OrdInscriptionResponse> {
    return this.http.get<OrdInscriptionResponse>(
      `${environment.ordExplorer}/inscription/${cat21OrdKeyOfCat(catId)}`,
      { headers: { Accept: 'application/json' } },
    );
  }

  /**
   * Look up an output by `txid:vout`. Returns scriptPubKey hex + the
   * inscriptions currently held at that output. The place-bid flow
   * uses this to auto-derive the seller's scriptPubKey without making
   * the user paste hex bytes by hand.
   */
  getOutput(outpoint: string): Observable<OrdOutputResponse> {
    return this.http.get<OrdOutputResponse>(
      `${environment.ordExplorer}/output/${outpoint}`,
      { headers: { Accept: 'application/json' } },
    );
  }

  /**
   * The cat numbers riding on a UTXO, ascending and deduped, read from
   * cat21-ord by the SDK's `getCatsAtOutput` (the same reader the backend's
   * `OrdClientService` uses, so both sides of the ask and bid drift check
   * see one answer).
   *
   * Load-bearing for the v3 asks + bids flow: the seller signs against
   * this exact array, and the backend re-verifies against its own live
   * cat21-ord read. If the two drift, the backend rejects with
   * `cats-bundle-drift`.
   *
   * Emits `null` when the output carries no cat any more or never existed
   * (cat21-ord answers 404, or `spent: true`) and `[]` for an unspent output
   * that carries no cat. An output cat21-ord has not indexed yet errors the
   * stream, as does any other answer, a malformed one included; callers map an
   * error to `ord-lookup-failed`.
   */
  getCatsAtOutput(txid: string, vout: number): Observable<number[] | null> {
    return defer(() => getCatsAtOutput(cat21OrdFetchReader(environment.ordExplorer), txid, vout));
  }
}
