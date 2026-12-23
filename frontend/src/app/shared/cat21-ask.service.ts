import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Observable, catchError, switchMap, throwError } from 'rxjs';

import {
  Cat21Ask,
  WalletService,
} from 'ordpool-sdk';

import { environment } from '../../environments/environment';
import { Cat21SessionService } from './cat21-session.service';
import { OpenPublish } from './wallet-waiting-notice/open-publish';
import { mapCat21HttpError } from './map-cat21-http-error';

/**
 * What the backend stores + returns. Historical per-ask BIP-322
 * fields (`signedAt`, `signature`) remain in the DB row for backwards
 * compat but are no longer authoritative, CREATE ask now
 * authenticates via the session-token layer.
 */
export interface PersistedCat21Ask extends Cat21Ask {
  id: string;
  createdAt: string;
}

/**
 * The backend's create-ask error codes (see cat21-indexer/backend
 * AsksController). Kept as a discriminated union so the UI can
 * surface the right human message without regex-matching on strings.
 */
export type CreateAskErrorCode =
  | 'invalid-ask-fields'
  | 'network-mismatch'
  | 'session-address-mismatch'
  | 'headline-not-in-bundle'
  | 'cats-bundle-drift'
  | 'outpoint-lookup-failed'
  | 'ord-lookup-failed'
  | 'cat-not-found'
  | 'not-current-owner'
  | 'outpoint-mismatch'
  | 'persist-race'
  | 'wallet-signature-failed'
  | 'wallet-swapped-mid-sign'
  | 'wallet-not-connected'
  | 'wallet-left-unpublished'
  | 'network-error'
  // Client-side: the SDK refuses the cat coin (another cat or an inscription
  // on another sat, runes, unknown content), so an accept could never settle.
  | 'cat-coin-refused'
  // Session-guard rejections (401 from Cat21SessionGuard):
  | 'session-headers-missing'
  | 'session-not-a-session-message'
  | 'session-malformed-address'
  | 'session-malformed-timestamp'
  | 'session-expired'
  | 'session-too-far-in-future'
  | 'session-signature-does-not-verify'
  | 'session-malformed-signature'
  | 'session-invalid-address'
  | 'session-unsupported-address-type';

export interface CreateAskError {
  code: CreateAskErrorCode;
  detail: string;
}

/**
 * Args for `Cat21AskService.publishAsk`. The caller supplies
 * the seller-known fields; the service composes them with the
 * connected wallet's addresses, obtains a session token (may prompt
 * the wallet the first time this session), and POSTs.
 */
export interface PublishAskArgs {
  catNumber: number;
  askSats: number;
  /** Cat's current on-chain outpoint (from `CatUtxoLookupService`). */
  catTxid: string;
  catVout: number;
  /**
   * Every cat currently riding on the UTXO. Backend cross-checks
   * against ord's live bundle and rejects on drift.
   */
  cats: number[];
}

/**
 * Composes the CAT-21 orderbook publish flow: build the DTO from the
 * connected wallet's identity → attach session-token headers via
 * `Cat21SessionService` → POST to `/api/v1/asks`.
 *
 * The wallet's `paymentAddress` lands on the seller-payment output
 * when a buyer accepts, read straight from the connected wallet.
 * NEVER derived from an on-chain lookup (SDK HARD RULE).
 *
 * The session-token layer replaces per-ask BIP-322 signatures.
 * Rationale (workspace CLAUDE.md): the orderbook layer is
 * convenience; the tamper-proof record is the PSBT + Bitcoin as the
 * ledger. A leaked session token can grief the orderbook but
 * cannot cost anyone Bitcoin, accepting an ask still requires
 * the buyer to sign a real PSBT the seller countersigns.
 */
@Injectable({ providedIn: 'root' })
export class Cat21AskService {
  private http = inject(HttpClient);
  private walletService = inject(WalletService);
  private session = inject(Cat21SessionService);
  private openPublish = inject(OpenPublish);

  private readonly baseUrl = `${environment.api}/api/v1/asks`;

  publishAsk(args: PublishAskArgs): Observable<PersistedCat21Ask> {
    const wallet = this.walletService.connectedWallet$.getValue();
    if (!wallet) {
      return throwError(() => ({
        code: 'wallet-not-connected' as const,
        detail: 'Connect a wallet before publishing an ask.',
      }));
    }

    const dto = {
      catNumber: args.catNumber,
      cats: args.cats,
      network: this.walletService.network,
      askSats: args.askSats,
      payTo: wallet.paymentAddress,
      catTxid: args.catTxid,
      catVout: args.catVout,
      ordinalsAddress: wallet.ordinalsAddress,
    };

    const headers$ = this.session.headersFor(wallet.ordinalsAddress).pipe(
      catchError((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        return throwError(() => ({
          code: 'wallet-signature-failed' as CreateAskErrorCode,
          detail: `Session sign failed: ${detail}`,
        }));
      }),
    );
    return this.openPublish.run(wallet, headers$, (headers) => this.http
      .post<PersistedCat21Ask>(this.baseUrl, dto, { headers: new HttpHeaders(headers) })
      .pipe(catchError((err) => throwError(() => this.mapHttpError(err, wallet.ordinalsAddress)))));
  }

  /**
   * Delete the caller's own ask for a cat. Requires session
   * auth (the backend enforces ownership: session address must
   * match the ask's ordinalsAddress).
   */
  deleteAskForCat(catNumber: number): Observable<void> {
    const wallet = this.walletService.connectedWallet$.getValue();
    if (!wallet) {
      return throwError(() => ({
        code: 'wallet-not-connected' as const,
        detail: 'Connect a wallet before deleting an ask.',
      }));
    }
    return this.session.headersFor(wallet.ordinalsAddress).pipe(
      switchMap((headers) =>
        this.http
          .delete<void>(`${this.baseUrl}/cat/${catNumber}`, { headers: new HttpHeaders(headers) })
          .pipe(catchError((err) => throwError(() => this.mapHttpError(err, wallet.ordinalsAddress)))),
      ),
    );
  }

  /**
   * GET the active ask for a cat, or null if none. The backend answers
   * an unlisted cat with 200 and a JSON null body; every HTTP error throws a
   * CreateAskError.
   */
  getAskForCat(catNumber: number): Observable<PersistedCat21Ask | null> {
    return this.http
      .get<PersistedCat21Ask | null>(`${this.baseUrl}/cat/${catNumber}`)
      .pipe(catchError((err: HttpErrorResponse) => throwError(() => this.mapHttpError(err, null))));
  }

  /**
   * Map an HTTP error into a `CreateAskError`. On a 401 the cached
   * session for `addressToClearOn401` is dropped so the next attempt
   * re-prompts.
   */
  private mapHttpError(err: unknown, addressToClearOn401: string | null): CreateAskError {
    return mapCat21HttpError<CreateAskErrorCode>(err, addressToClearOn401, this.session);
  }
}
