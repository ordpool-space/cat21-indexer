import { inject, Injectable } from '@angular/core';
import { map, Observable, of, switchMap, throwError } from 'rxjs';

import {
  buildCat21SessionMessage,
  CAT21_SESSION_VALIDITY_MS,
  toWalletRequestError,
  WalletLeftError,
  WalletNotConnectedError,
  WalletRequestError,
  WalletService,
} from 'ordpool-sdk';

/**
 * Session-token capability layer for the cat21-indexer frontend.
 *
 * The user signs ONE BIP-322 message per ~24h, the SDK's sign-in text
 * that names the site, the address and what it allows; every orderbook mutation
 * (CREATE ask, DELETE ask, DELETE bid) attaches three
 * headers derived from the cached session, and the backend
 * Cat21SessionGuard verifies them.
 *
 * Cache key: the ordinals address. A wallet swap ends the effective
 * session; the new address requires a fresh signature. Storage:
 * `localStorage[cat21-session-<address>]`, same origin as the app;
 * a leaked token grants the orderbook-grief capability for the
 * remainder of its window, but cannot cost anyone Bitcoin
 * (workspace CLAUDE.md philosophy: PSBT + Bitcoin is the ledger).
 */
/**
 * Plain string-keyed record so it slots directly into Angular's
 * `new HttpHeaders(...)` constructor (which wants a Record-shaped
 * index signature, not a typed interface).
 */
export type Cat21SessionHeaders = {
  [key: string]: string;
} & {
  'X-Cat21-Session-Address': string;
  'X-Cat21-Session-Valid-Until': string;
  'X-Cat21-Session-Signature': string;
};

interface CachedSession {
  address: string;
  validUntilIso: string;
  signature: string;
}

const STORAGE_KEY_PREFIX = 'cat21-session-';

/**
 * Grace window at the client, if a cached session expires within
 * the next 60 seconds, refresh it proactively so a mutation doesn't
 * cross the wire with a token that's already expired by the time
 * the backend reads it.
 */
const CLIENT_REFRESH_GRACE_MS = 60_000;

/** A sign-in made for this very attempt and refused for its time: only the visitor's clock can be off. */
export const CLOCK_WRONG_SENTENCE = "Your computer's clock seems to be wrong, so this sign-in was not accepted. Set the clock and try again.";
export const SIGN_IN_AGAIN_SENTENCE = 'Your saved sign-in is not valid any more. Try again to sign in once more.';

/** Beside the button that lists: a saved sign-in is used again, so the wallet does not always ask. */
export const SIGN_IN_HINT = `Your wallet may ask you to sign in to the orderbook. That holds for ${CAT21_SESSION_VALIDITY_MS / 3_600_000} hours and costs nothing.`;

/**
 * The wallet's own words, without the full stop; empty when it sent none. The
 * `message` of a `WalletRequestError` is for the log. Phantom and Alby throw an
 * `Error` with their words, which the SDK hands on as it is.
 */
function reasonOf(cause: unknown): string {
  const err = toWalletRequestError(cause);
  return ((err instanceof WalletRequestError ? err.walletMessage : err.message) ?? '').trim().replace(/\.$/, '');
}

/**
 * No sign-in came about: the visitor declined it, or the wallet failed. Both
 * dialogs show `detail`, so it is a sentence for every wallet: some send a
 * code with a refusal, some only a message.
 */
export class SignInError extends Error {
  readonly code = 'wallet-signature-failed';
  readonly detail: string;

  constructor(cause: unknown) {
    const reason = reasonOf(cause);
    super(`The sign-in with your wallet did not work${reason && ` (${reason})`}. Try again and it asks you once more.`);
    this.name = 'SignInError';
    this.detail = this.message;
  }
}

/** What a page shows for an error of `headersFor`. The SDK words a wallet that is gone itself. */
export function signInFailure(err: unknown): Error {
  return err instanceof WalletLeftError || err instanceof WalletNotConnectedError ? err : new SignInError(err);
}

@Injectable({ providedIn: 'root' })
export class Cat21SessionService {
  private walletService = inject(WalletService);
  /** Addresses whose last headers came from a signature made for that attempt, not from the cache. */
  private readonly justSigned = new Set<string>();

  /**
   * Return headers for a request that must authenticate as
   * `address`. Prompts the wallet for a fresh session sig if none
   * cached, expired, or approaching expiry. Errors with the SDK's
   * `WalletLeftError` when the connected wallet is not the one of `address`,
   * also with a saved session: the visitor left that wallet, and another try
   * would not help. A failed sign-in comes out as the SDK gave it:
   * `signInFailure` words it, after the SDK has seen whether that wallet left.
   */
  headersFor(address: string): Observable<Cat21SessionHeaders> {
    if (this.walletService.connectedWallet$.getValue()?.ordinalsAddress !== address) {
      return throwError(() => new WalletLeftError('published'));
    }
    return this.ensureCachedSession(address).pipe(
      map((cached) => ({
        'X-Cat21-Session-Address': cached.address,
        'X-Cat21-Session-Valid-Until': cached.validUntilIso,
        'X-Cat21-Session-Signature': cached.signature,
      })),
    );
  }

  /**
   * Wipe the cached session for `address`. Call this on a 401 from
   * the backend (session server-side rejected, probably clock drift
   * or an old cache) so the next attempt prompts for a fresh sign.
   */
  clearFor(address: string): void {
    try {
      localStorage.removeItem(this.keyFor(address));
    } catch {
      // Ignore quota / opaque-origin errors, the cache is best-effort.
    }
  }

  /** What to tell when the backend refused the last headers of `address` because of their time. */
  timeRefusalSentence(address: string): string {
    return this.justSigned.has(address) ? CLOCK_WRONG_SENTENCE : SIGN_IN_AGAIN_SENTENCE;
  }

  private ensureCachedSession(address: string): Observable<CachedSession> {
    const cached = this.readCache(address);
    const nowMs = Date.now();
    if (
      cached &&
      Date.parse(cached.validUntilIso) - nowMs > CLIENT_REFRESH_GRACE_MS
    ) {
      this.justSigned.delete(address);
      return of(cached);
    }
    return this.signFreshSession(address, nowMs);
  }

  private signFreshSession(address: string, nowMs: number): Observable<CachedSession> {
    const validUntilIso = new Date(nowMs + CAT21_SESSION_VALIDITY_MS).toISOString();
    const message = buildCat21SessionMessage({ address, validUntilIso });
    return this.walletService
      .signMessage({
        address,
        message,
        network: this.walletService.network,
      })
      .pipe(
        switchMap((result) => {
          const session: CachedSession = {
            address,
            validUntilIso,
            signature: result.signature,
          };
          this.justSigned.add(address);
          this.writeCache(session);
          return of(session);
        }),
      );
  }

  private readCache(address: string): CachedSession | null {
    try {
      const raw = localStorage.getItem(this.keyFor(address));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as CachedSession;
      if (
        parsed &&
        typeof parsed.address === 'string' &&
        typeof parsed.validUntilIso === 'string' &&
        typeof parsed.signature === 'string' &&
        parsed.address === address
      ) {
        return parsed;
      }
      return null;
    } catch {
      // Malformed cache entry, treat as absent so the caller re-prompts.
      return null;
    }
  }

  private writeCache(session: CachedSession): void {
    try {
      localStorage.setItem(this.keyFor(session.address), JSON.stringify(session));
    } catch {
      // Quota / opaque-origin, the sign will still succeed for this
      // request; the next one just re-prompts.
    }
  }

  private keyFor(address: string): string {
    return `${STORAGE_KEY_PREFIX}${address}`;
  }
}
