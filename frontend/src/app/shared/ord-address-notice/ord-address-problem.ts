import { HttpErrorResponse } from '@angular/common/http';

/**
 * Why an ord `/address/<a>` request failed, as the page words it:
 *
 * - `too-many-outputs`: cat21-ord refuses an address with more outputs than
 *   it lists per request, 400 with a plain-text body such as
 *   `address 1A1z… has 83813 outputs, more than the limit of 10000 per request`
 *   (captured from ord.cat21.space 2026-12-11). Retrying does not help.
 * - `busy`: 503 (ord is at its concurrency limit, sends Retry-After) or 504
 *   (the request ran into ord's time limit). Trying again later may work.
 * - `failed`: anything else, a network error included.
 */
export type OrdAddressProblem = 'too-many-outputs' | 'busy' | 'failed';

const TOO_MANY_OUTPUTS = /has \d+ outputs, more than the limit of \d+ per request/;

/** The HttpErrorResponse behind `err`, following `cause` (rxResourceFixed wraps it in an Error). */
function httpError(err: unknown): HttpErrorResponse | null {
  for (let e: unknown = err, depth = 0; e && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof HttpErrorResponse) return e;
  }
  return null;
}

export function ordAddressProblem(err: unknown): OrdAddressProblem {
  const http = httpError(err);
  if (!http) return 'failed';
  if (http.status === 400 && typeof http.error === 'string' && TOO_MANY_OUTPUTS.test(http.error)) return 'too-many-outputs';
  if (http.status === 503 || http.status === 504) return 'busy';
  return 'failed';
}
