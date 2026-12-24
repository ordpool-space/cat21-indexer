import { HttpErrorResponse } from '@angular/common/http';

/** The `{ code, detail }` error shape the orderbook services expose. */
export interface Cat21HttpError<C extends string = string> {
  code: C;
  detail: string;
}

/** The guard's codes for a sign-in whose end does not fit the backend's clock. */
export const SESSION_TIME_CODES: readonly string[] = ['session-expired', 'session-too-far-in-future'];

/** Shown after publishing or withdrawing an ask or a bid was refused for too many requests. */
export const TOO_MANY_REQUESTS_SENTENCE =
  'Too many requests in the last minute, so nothing was changed. Wait a minute, then try again.';

/** What the mapping needs of `Cat21SessionService`. */
export interface RefusedSession {
  clearFor(address: string): void;
  timeRefusalSentence(address: string): string;
}

/**
 * Map an HTTP failure into the `{ code, detail }` shape both orderbook
 * services return. The backend sends `{ code, detail }` in the body for
 * BadRequests, so those pass through verbatim. On a 401 (session token
 * rejected by the backend guard) with an address in hand, the cached session
 * is dropped, so the person's next click asks the wallet again; nothing asks
 * it by itself. A refusal for the time says what the person can do. A 429 with
 * an address in hand says that nothing was changed: the backend counts a
 * request before it does anything else, and only the actions carry an address,
 * never a read. It goes by the status, because HTTP/2 has no status text. Anything
 * else collapses to `network-error` with a readable detail.
 */
export function mapCat21HttpError<C extends string>(
  err: unknown,
  addressToClearOn401: string | null | undefined,
  session: RefusedSession,
): Cat21HttpError<C> {
  if (err instanceof HttpErrorResponse) {
    const body = err.error as { code?: string; detail?: string } | undefined;
    if (err.status === 401 && addressToClearOn401) {
      session.clearFor(addressToClearOn401);
      if (body?.code && SESSION_TIME_CODES.includes(body.code)) {
        return { code: body.code as C, detail: session.timeRefusalSentence(addressToClearOn401) };
      }
    }
    if (err.status === 429 && addressToClearOn401) {
      return { code: 'network-error' as C, detail: TOO_MANY_REQUESTS_SENTENCE };
    }
    if (body?.code) {
      return { code: body.code as C, detail: body.detail ?? err.statusText };
    }
    return { code: 'network-error' as C, detail: `${err.status} ${err.statusText}` };
  }
  return { code: 'network-error' as C, detail: err instanceof Error ? err.message : String(err) };
}
