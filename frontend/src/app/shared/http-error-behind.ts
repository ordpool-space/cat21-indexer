import { HttpErrorResponse } from '@angular/common/http';

/** The HttpErrorResponse behind `err`, following `cause` (rxResourceFixed wraps it in an Error). */
export function httpErrorBehind(err: unknown): HttpErrorResponse | null {
  for (let e: unknown = err, depth = 0; e && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof HttpErrorResponse) return e;
  }
  return null;
}
