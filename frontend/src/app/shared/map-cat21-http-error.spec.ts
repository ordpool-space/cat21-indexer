/**
 * @test-kind unit
 * Real:   mapCat21HttpError and Angular's HttpErrorResponse
 * Faked:  nothing; the error bodies are the backend's 400 shape `{ code, detail }`
 * Proves: a backend rejection reaches the page as its code plus the backend's own sentence (the sell modal shows
 *         `detail` after "Couldn't publish ask."), never as the bare code
 */
import { HttpErrorResponse } from '@angular/common/http';

import { mapCat21HttpError, RefusedSession } from './map-cat21-http-error';

describe('mapCat21HttpError', () => {
  const cleared: string[] = [];
  const session: RefusedSession = { clearFor: (a) => { cleared.push(a); }, timeRefusalSentence: (a) => `time refused for ${a}` };
  beforeEach(() => { cleared.length = 0; });

  it('outpoint-lookup-failed carries the backend sentence a person reads', () => {
    const err = new HttpErrorResponse({
      status: 400,
      statusText: 'Bad Request',
      error: { code: 'outpoint-lookup-failed', detail: 'The coin could not be checked right now. Please try again in a moment.' },
    });
    expect(mapCat21HttpError(err, null, session)).toEqual({
      code: 'outpoint-lookup-failed',
      detail: 'The coin could not be checked right now. Please try again in a moment.',
    });
  });

  it.each(['session-expired', 'session-too-far-in-future'])('a 401 clears the session of the address in hand and keeps the guard\'s code: %s, in words a person can act on', (code) => {
    const err = new HttpErrorResponse({ status: 401, statusText: 'Unauthorized', error: { code, detail: `X-Cat21-Session-Valid-Until: ${code}` } });
    expect(mapCat21HttpError(err, 'bc1pseller', session)).toEqual({ code, detail: 'time refused for bc1pseller' });
    expect(cleared).toEqual(['bc1pseller']);
  });

  it('a 401 for any other reason clears the session too and says nothing about a clock', () => {
    const err = new HttpErrorResponse({ status: 401, statusText: 'Unauthorized', error: { code: 'session-signature-does-not-verify', detail: 'rejected' } });
    expect(mapCat21HttpError(err, 'bc1pseller', session)).toEqual({ code: 'session-signature-does-not-verify', detail: 'rejected' });
    expect(cleared).toEqual(['bc1pseller']);
  });

  it('a body without a code is network-error with the status line', () => {
    const err = new HttpErrorResponse({ status: 502, statusText: 'Bad Gateway', error: '<html>' });
    expect(mapCat21HttpError(err, null, session)).toEqual({ code: 'network-error', detail: '502 Bad Gateway' });
  });

  it.each(['', 'OK', 'Too Many Requests'])('a 429 for an action says that nothing was changed, whatever its status text (%j), and keeps the session', (statusText) => {
    const err = new HttpErrorResponse({ status: 429, statusText, error: { statusCode: 429, message: 'ThrottlerException: Too Many Requests' } });
    expect(mapCat21HttpError(err, 'bc1pseller', session)).toEqual({
      code: 'network-error',
      detail: 'Too many requests in the last minute, so nothing was changed. Wait a minute, then try again.',
    });
    expect(cleared).toEqual([]);
  });

  it('a 429 for a read carries the status line, because a read changes nothing', () => {
    const err = new HttpErrorResponse({ status: 429, statusText: 'Too Many Requests', error: null });
    expect(mapCat21HttpError(err, null, session)).toEqual({ code: 'network-error', detail: '429 Too Many Requests' });
  });
});
