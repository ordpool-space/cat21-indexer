/**
 * @test-kind unit
 * Real:   PriceService with its clock and its reading of the tab's visibility, the SDK's currentRate
 * Faked:  the backend's answer (HttpTestingController), the time, `visibilityState`
 * Proves: the rate stays current on an open page, a hidden tab asks nothing,
 *         an old rate is none, and all listeners share one request
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { RATE_TOO_OLD_MS } from 'ordpool-sdk';
import { Subscription } from 'rxjs';

import { environment } from '../../environments/environment';
import { ASK_RATE_AGAIN_MS, ASK_RATE_MS, PriceService } from './price.service';

const URL = `${environment.mempoolApiUrl}/api/v1/prices`;

describe('PriceService', () => {
  let http: HttpTestingController;
  let service: PriceService;
  let seen: (number | null)[];
  let listeners: Subscription;

  const listen = (into = seen): Subscription => {
    const s = service.getBtcUsd().subscribe((v) => into.push(v));
    listeners.add(s);
    return s;
  };
  const show = (state: 'visible' | 'hidden'): void => {
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
    jest.advanceTimersByTime(0);
  };
  const pass = (ms: number): void => { jest.advanceTimersByTime(ms); };
  /** The one request that is open now. */
  const request = (): TestRequest => http.expectOne(URL);
  const answer = (USD: number, ageMs = 0): void => request().flush({ time: Math.floor((Date.now() - ageMs) / 1000), USD });
  const fail = (): void => request().flush('busy', { status: 503, statusText: 'Service Unavailable' });

  beforeEach(() => {
    jest.useFakeTimers({ now: 1_798_000_000_000 });
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
    service = TestBed.inject(PriceService);
    seen = [];
    listeners = new Subscription();
    show('visible');
  });

  afterEach(() => {
    listeners.unsubscribe();
    http.verify();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('a visible page asks at once and again every ten minutes', () => {
    listen();
    pass(0);
    answer(50_000);
    pass(ASK_RATE_MS - 1);
    http.expectNone(URL);
    pass(1);
    answer(51_000);
    expect(seen).toEqual([null, 50_000, 51_000]);
  });

  it('all listeners share one request, and one that comes later has the rate at once', () => {
    const [second, third]: (number | null)[][] = [[], []];
    listen();
    listen(second);
    pass(0);
    answer(50_000);
    listen(third);
    expect([second, third]).toEqual([[null, 50_000], [50_000]]);
  });

  it('going from page to page asks no sooner, and without a listener nothing is asked', () => {
    const first = listen();
    pass(0);
    answer(50_000);
    first.unsubscribe();
    pass(ASK_RATE_MS / 2);
    const next: (number | null)[] = [];
    const second = listen(next);
    expect(next).toEqual([50_000]);
    pass(ASK_RATE_MS / 2 - 1);
    http.expectNone(URL);
    pass(1);
    answer(51_000);
    second.unsubscribe();
    pass(ASK_RATE_MS * 3);
    http.expectNone(URL);
    expect(next).toEqual([50_000, 51_000]);
  });

  it('a page left before the answer came asks again on the next one', () => {
    const first = listen();
    pass(0);
    const open = request();
    first.unsubscribe();
    expect(open.cancelled).toBe(true);
    listen();
    pass(0);
    answer(50_000);
    expect(seen).toEqual([null, null, 50_000]);
  });

  it('a hidden tab asks nothing; back in it, it asks once and then every ten minutes', () => {
    listen();
    pass(0);
    answer(50_000);
    show('hidden');
    pass(ASK_RATE_MS * 5);
    http.expectNone(URL);
    show('visible');
    answer(52_000);
    pass(ASK_RATE_MS - 1);
    http.expectNone(URL);
    pass(1);
    answer(53_000);
    expect(seen).toEqual([null, 50_000, 52_000, 53_000]);
  });

  it('back after a moment it asks at once, not only when the ten minutes are over', () => {
    listen();
    pass(0);
    answer(50_000);
    show('hidden');
    pass(ASK_RATE_AGAIN_MS);
    show('visible');
    answer(51_000);
    pass(ASK_RATE_MS - 1);
    http.expectNone(URL);
    expect(seen).toEqual([null, 50_000, 51_000]);
  });

  it('after a failure the last rate stays, and the page asks again after a minute, one request at a time', () => {
    listen();
    pass(0);
    answer(50_000);
    pass(ASK_RATE_MS);
    fail();
    pass(ASK_RATE_AGAIN_MS - 1);
    http.expectNone(URL);
    pass(1);
    const slow = request();
    pass(ASK_RATE_AGAIN_MS * 5);
    http.expectNone(URL);
    expect(seen).toEqual([null, 50_000]);
    slow.flush({ time: Math.floor(Date.now() / 1000), USD: 51_000 });
    expect(seen).toEqual([null, 50_000, 51_000]);
  });

  it('a rate goes the moment it is too old, while every request fails', () => {
    listen();
    pass(0);
    const age = RATE_TOO_OLD_MS - 5 * ASK_RATE_AGAIN_MS;
    answer(50_000, age);
    pass(5 * ASK_RATE_AGAIN_MS);
    expect(seen).toEqual([null, 50_000]);
    pass(1);
    expect(seen).toEqual([null, 50_000, null]);
  });

  it('a rate that is too old when it arrives is none', () => {
    listen();
    pass(0);
    answer(50_000, RATE_TOO_OLD_MS + 1);
    expect(seen).toEqual([null]);
  });

  it('an answer that is too old takes no newer rate away, and is asked for again after a minute', () => {
    listen();
    pass(0);
    answer(50_000);
    pass(ASK_RATE_MS);
    answer(40_000, RATE_TOO_OLD_MS + 1);
    expect(seen).toEqual([null, 50_000]);
    pass(ASK_RATE_AGAIN_MS - 1);
    http.expectNone(URL);
    pass(1);
    answer(51_000);
    expect(seen).toEqual([null, 50_000, 51_000]);
  });

  it('a clock that runs an hour behind the backend leaves the rate standing until it is too old by that clock', () => {
    listen();
    pass(0);
    const HOUR = 60 * ASK_RATE_AGAIN_MS;
    answer(50_000, -HOUR);
    show('hidden');
    pass(RATE_TOO_OLD_MS + HOUR);
    expect(seen).toEqual([null, 50_000]);
    show('visible');
    fail();
    expect(seen).toEqual([null, 50_000]);
    pass(1);
    expect(seen).toEqual([null, 50_000, null]);
  });

  it('a tab that comes back after hours shows no old rate while it asks', () => {
    listen();
    pass(0);
    answer(50_000);
    show('hidden');
    jest.setSystemTime(Date.now() + RATE_TOO_OLD_MS + 1);
    show('visible');
    expect(seen).toEqual([null, 50_000, null]);
    answer(52_000);
    expect(seen).toEqual([null, 50_000, null, 52_000]);
  });

  it.each([{ USD: -1, time: 1_798_000_000 }, { USD: 0, time: 1_798_000_000 }, { USD: 50_000 }, { time: 1_798_000_000 }, null])(
    'the answer %j holds no rate and is asked for again after a minute', (body) => {
      listen();
      pass(0);
      request().flush(body);
      expect(seen).toEqual([null]);
      pass(ASK_RATE_AGAIN_MS);
      answer(50_000);
      expect(seen).toEqual([null, 50_000]);
    });
});
