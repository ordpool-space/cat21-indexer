/**
 * @test-kind unit
 * Real:   mapCat21HttpError and Angular's HttpErrorResponse
 * Faked:  nothing; the error bodies are the backend's 400 shape `{ code, detail }`
 * Proves: a backend rejection reaches the page as its code plus the backend's own sentence (the sell modal shows
 *         `detail` after "Couldn't publish listing."), never as the bare code
 */
import { HttpErrorResponse } from '@angular/common/http';

import { mapCat21HttpError } from './map-cat21-http-error';

describe('mapCat21HttpError', () => {
  const noClear = () => undefined;

  it('outpoint-lookup-failed carries the backend sentence a person reads', () => {
    const err = new HttpErrorResponse({
      status: 400,
      statusText: 'Bad Request',
      error: { code: 'outpoint-lookup-failed', detail: 'The coin could not be checked right now. Please try again in a moment.' },
    });
    expect(mapCat21HttpError(err, null, noClear)).toEqual({
      code: 'outpoint-lookup-failed',
      detail: 'The coin could not be checked right now. Please try again in a moment.',
    });
  });

  it('a 401 clears the session of the address in hand and keeps the guard\'s code', () => {
    const cleared: string[] = [];
    const err = new HttpErrorResponse({ status: 401, statusText: 'Unauthorized', error: { code: 'session-expired', detail: 'expired' } });
    expect(mapCat21HttpError(err, 'bc1pseller', (a) => cleared.push(a))).toEqual({ code: 'session-expired', detail: 'expired' });
    expect(cleared).toEqual(['bc1pseller']);
  });

  it('a body without a code is network-error with the status line', () => {
    const err = new HttpErrorResponse({ status: 502, statusText: 'Bad Gateway', error: '<html>' });
    expect(mapCat21HttpError(err, null, noClear)).toEqual({ code: 'network-error', detail: '502 Bad Gateway' });
  });
});
