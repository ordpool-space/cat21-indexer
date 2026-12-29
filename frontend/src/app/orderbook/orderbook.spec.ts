/**
 * @test-kind unit
 * Real:   Orderbook component, its template and the router
 * Faked:  the backend's GET /api/v1/asks/:ipp/:page -> HttpTestingController (body shape: the backend's PaginatedAsksDto)
 * Faked:  PriceService.getBtcUsd -> of(rate) (the BTC/USD rate is IO)
 * Proves: the feed asks for the right page (defaults on missing or malformed params), computes the page count, builds the Buy query, renders the error alert with a working Retry, and pages forward;
 *         each row shows thumbnail, cat link, price in sats with its USD value (left out without a rate), date, bundle size and a labelled Buy
 */
import { describe, expect, it, jest } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of } from 'rxjs';

import { Network } from 'ordpool-sdk';

import { PersistedCat21Ask } from '../shared/cat21-ask.service';
import { PriceService } from '../shared/price.service';
import { Orderbook } from './orderbook';

const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';
const PAY_ADDR = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8zeqchgx';

const ask = (over: Partial<PersistedCat21Ask> = {}): PersistedCat21Ask => ({
  id: 'uuid-1',
  catNumber: 42,
  cats: [42],
  network: Network.Mainnet,
  askSats: 21_000,
  payTo: PAY_ADDR as never,
  catTxid: REAL_TXID,
  catVout: 0,
  ordinalsAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9' as never,
  signedAt: 1_784_400_000,
  signature: 'sig',
  createdAt: '2026-07-19T10:00:00.000Z',
  ...over,
});

async function setup(opts: { ipp?: number; page?: number } = {}) {
  await TestBed.configureTestingModule({
    imports: [Orderbook],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: PriceService, useValue: { getBtcUsd: () => of(null) } },
    ],
  })
    .overrideComponent(Orderbook, { set: { template: '', imports: [] } })
    .compileComponents();

  const fixture = TestBed.createComponent(Orderbook);
  if (opts.ipp !== undefined) fixture.componentRef.setInput('itemsPerPage', opts.ipp);
  if (opts.page !== undefined) fixture.componentRef.setInput('currentPage', opts.page);
  fixture.detectChanges();

  return {
    fixture,
    component: fixture.componentInstance,
    httpMock: TestBed.inject(HttpTestingController),
    router: TestBed.inject(Router),
  };
}

describe('Orderbook: paginated feed loader', () => {

  it('fetches the default page (ipp=25, page=1) from /api/v1/asks/:ipp/:page', async () => {
    const { httpMock } = await setup();
    const req = httpMock.expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/25/1'));
    req.flush({ total: 0, currentPage: 1, itemsPerPage: 25, items: [] });
    httpMock.verify();
  });

  it('honors URL-supplied itemsPerPage + currentPage', async () => {
    const { httpMock } = await setup({ ipp: 10, page: 3 });
    const req = httpMock.expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/10/3'));
    req.flush({ total: 42, currentPage: 3, itemsPerPage: 10, items: [] });
    httpMock.verify();
  });

  // Regression: previously, on bare `/orderbook` (no route params),
  // Angular's withComponentInputBinding calls the transform with
  // `undefined`, `numberAttribute(undefined)` returns `NaN`, and the
  // resource GETs `/api/v1/asks/NaN/NaN` → backend 400 → alert.
  // The positiveIntAttr transform now falls back to the input's default.
  it('falls back to defaults (25 / 1) when route params are undefined (bare /orderbook)', async () => {
    const { httpMock } = await setup({ ipp: undefined as never, page: undefined as never });
    const req = httpMock.expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/25/1'));
    req.flush({ total: 0, currentPage: 1, itemsPerPage: 25, items: [] });
    httpMock.verify();
  });

  // Router transforms fire on the string values from the URL; simulate a few
  // of them (empty string, "abc", "0", "-3"), all should collapse to the
  // input's default rather than propagate garbage into the URL. TestBed is
  // stateful per-test, so each bad-value case gets its own `it` block.
  it.each([
    { bad: '', label: 'empty string' },
    { bad: 'abc', label: 'non-numeric string' },
    { bad: '0', label: 'zero' },
    { bad: '-3', label: 'negative' },
  ])('falls back to defaults when route params are malformed ($label)', async ({ bad }) => {
    const { httpMock } = await setup({ ipp: bad as never, page: bad as never });
    const req = httpMock.expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/25/1'));
    req.flush({ total: 0, currentPage: 1, itemsPerPage: 25, items: [] });
    httpMock.verify();
  });

  it('exposes the feed via feedResource.value() once loaded', async () => {
    const { component, httpMock } = await setup();
    const feed = { total: 1, currentPage: 1, itemsPerPage: 25, items: [ask()] };
    httpMock.expectOne(() => true).flush(feed);
    // rxResourceFixed updates its value signal asynchronously, one microtask cycle.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(component.feedResource.value()).toEqual(feed);
  });

  it('computes totalPages from total / itemsPerPage (ceil)', async () => {
    const { component, httpMock } = await setup({ ipp: 25 });
    httpMock.expectOne(() => true).flush({ total: 55, currentPage: 1, itemsPerPage: 25, items: [] });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(component.totalPages()).toBe(3);
  });

  it('totalPages defaults to 1 when the feed has not loaded yet', async () => {
    const { component } = await setup();
    // No .flush(), feed pending.
    expect(component.totalPages()).toBe(1);
  });

  it('goToPage clamps to [1, totalPages] and navigates via router', async () => {
    const { component, router, httpMock } = await setup({ ipp: 25 });
    httpMock.expectOne(() => true).flush({ total: 100, currentPage: 1, itemsPerPage: 25, items: [] });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const navSpy = jest.spyOn(router, 'navigate').mockResolvedValue(true as never);

    component.goToPage(2);
    expect(navSpy).toHaveBeenCalledWith(['/orderbook', 25, 2]);

    // Out-of-range → no navigation.
    navSpy.mockClear();
    component.goToPage(0);
    expect(navSpy).not.toHaveBeenCalled();
    component.goToPage(5); // totalPages = 4
    expect(navSpy).not.toHaveBeenCalled();
  });
});

describe('Orderbook: buyQueryParams per row', () => {

  it('threads catNumber + askSats + sellerPaymentAddress + catOutpoint through to place-bid', async () => {
    const { component } = await setup();
    const row = ask({ catNumber: 7, askSats: 42_000, catTxid: 'bb'.repeat(32), catVout: 3 });
    const params = component.buyQueryParams(row);
    expect(params['catNumber']).toBe('7');
    expect(params['askPrice']).toBe('42000');
    expect(params['payTo']).toBe(PAY_ADDR);
    expect(params['catTxid']).toBe('bb'.repeat(32));
    expect(params['catVout']).toBe('3');
    // Intent-lock: place-bid's stale check compares this against the
    // cat's current outpoint. If the row survived the archiver's cycle
    // but got sold in between, the buyer sees "stale" instead of
    // building a doomed PSBT.
    expect(params['fromAsk']).toBe('1');
  });
});

/**
 * The orderbook's own template, rendered. The backend answer is the IO
 * boundary (`HttpTestingController`); everything above it is the real
 * component, its template and the router.
 */
async function setupRendered(btcUsd: number | null = null) {
  await TestBed.configureTestingModule({
    imports: [Orderbook],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      // The BTC/USD rate is IO (GET <mempool>/api/v1/prices); the spec sets it.
      { provide: PriceService, useValue: { getBtcUsd: () => of(btcUsd) } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(Orderbook);
  fixture.detectChanges();
  // rxResourceFixed settles its signals a few microtasks after the answer.
  const render = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    fixture.detectChanges();
  };
  const byTestId = (id: string) => fixture.nativeElement.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  return { fixture, render, byTestId, httpMock: TestBed.inject(HttpTestingController), router: TestBed.inject(Router) };
}

describe('Orderbook: rendered states', () => {

  // The lede says what an ask is: the current owner's, checked by cat21.space
  // at insert (the seller's session, the UTXO's holder, the cats on it). No
  // per-ask signature exists, so the page does not call the asks signed.
  it('the lede names the asks as the current owner\'s, checked by cat21.space', async () => {
    const { render, byTestId, httpMock } = await setupRendered();
    httpMock.expectOne((r) => r.url.endsWith('/api/v1/asks/25/1')).flush({ total: 0, currentPage: 1, itemsPerPage: 25, items: [] });
    await render();
    expect(byTestId('orderbook-lede')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Welcome to the Bazaar. Asks from the current owner, checked by cat21.space. Cats that move drop off the list. Bring a Bitcoin wallet, take one home.',
    );
  });

  it('a failed feed load renders the error alert, and Retry asks for the same page again', async () => {
    const { render, byTestId, httpMock } = await setupRendered();
    httpMock
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/25/1'))
      .flush({ statusCode: 500, message: 'boom' }, { status: 500, statusText: 'Internal Server Error' });
    await render();

    const alert = byTestId('orderbook-error');
    expect(alert?.textContent).toContain("Couldn't load the orderbook.");

    (alert!.querySelector('a[role="button"]') as HTMLAnchorElement).click();
    await render();
    httpMock
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/25/1'))
      .flush({ total: 0, currentPage: 1, itemsPerPage: 25, items: [] });
    await render();
    expect(byTestId('orderbook-empty')?.textContent).toContain('No active asks right now.');
    httpMock.verify();
  });

  it('a multi-page feed renders Prev disabled and Next enabled, and Next opens page 2', async () => {
    const { fixture, render, byTestId, httpMock, router } = await setupRendered();
    httpMock
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/25/1'))
      .flush({ total: 60, currentPage: 1, itemsPerPage: 25, items: [ask()] });
    await render();

    const prev = byTestId('orderbook-pagination-prev') as HTMLButtonElement;
    const next = byTestId('orderbook-pagination-next') as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    const navSpy = jest.spyOn(router, 'navigate').mockResolvedValue(true as never);
    next.click();
    expect(navSpy).toHaveBeenCalledWith(['/orderbook', 25, 2]);

    // The route binds page 2 into the input; the feed then asks for page 2.
    fixture.componentRef.setInput('currentPage', 2);
    await render();
    httpMock
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/25/2'))
      .flush({ total: 60, currentPage: 2, itemsPerPage: 25, items: [ask({ id: 'uuid-2', catNumber: 7 })] });
    await render();
    expect(byTestId('orderbook-row-cat')?.textContent?.trim()).toBe('Cat #7');
    httpMock.verify();
  });
});

describe('Orderbook: the ask table', () => {
  const NBSP = '\u00a0';

  it('a row shows the cat (thumbnail, number, link), the price in sats with USD below, the date and Buy', async () => {
    const { render, byTestId, httpMock } = await setupRendered(100_000);
    httpMock
      .expectOne((r) => r.url.endsWith('/api/v1/asks/25/1'))
      .flush({ total: 1, currentPage: 1, itemsPerPage: 25, items: [ask({ catNumber: 1385, askSats: 12_582 })] });
    await render();

    expect(byTestId('orderbook-row-cat')?.textContent?.trim()).toBe('Cat #1385');
    expect(byTestId('orderbook-row-cat')?.closest('a')?.getAttribute('href')).toBe('/cat/1385');
    expect(byTestId('orderbook-row')?.querySelector('img.ob-thumb')?.getAttribute('src')).toMatch(/\/api\/cat\/1385\/image\.svg$/);
    expect(byTestId('orderbook-row-price')?.querySelector('.ob-sats')?.textContent?.trim()).toBe(`12${NBSP}582${NBSP}sats`);
    expect(byTestId('orderbook-row-usd')?.textContent?.trim()).toBe('$12.58');
    expect(byTestId('orderbook-row-signed-at')?.textContent?.trim()).toBe('2026-07-18');
    expect(byTestId('orderbook-row-buy')?.getAttribute('aria-label')).toBe(`Buy cat #1385 for 12${NBSP}582${NBSP}sats`);
    httpMock.verify();
  });

  it('a price from 0.01 BTC on reads in bitcoin, in the cell and in the name of Buy', async () => {
    const { fixture, render, httpMock } = await setupRendered(100_000);
    httpMock
      .expectOne((r) => r.url.endsWith('/api/v1/asks/25/1'))
      .flush({ total: 2, currentPage: 1, itemsPerPage: 25, items: [ask({ catNumber: 1385, askSats: 999_999 }), ask({ catNumber: 1386, askSats: 1_000_000 })] });
    await render();
    const all = (selector: string) => [...(fixture.nativeElement as HTMLElement).querySelectorAll(selector)];
    expect(all('.ob-sats').map((el) => el.textContent?.trim())).toEqual([`999${NBSP}999${NBSP}sats`, `0.01000000${NBSP}BTC`]);
    expect(all('[data-testid="orderbook-row-usd"]').map((el) => el.textContent?.trim())).toEqual(['$1,000.00', '$1,000.00']);
    expect(all('[data-testid="orderbook-row-buy"]').map((el) => el.getAttribute('aria-label'))).toEqual([`Buy cat #1385 for 999${NBSP}999${NBSP}sats`, `Buy cat #1386 for 0.01000000${NBSP}BTC`]);
    httpMock.verify();
  });

  it('without a BTC/USD rate the USD line is left out, never shown as 0', async () => {
    const { render, byTestId, httpMock } = await setupRendered(null);
    httpMock
      .expectOne((r) => r.url.endsWith('/api/v1/asks/25/1'))
      .flush({ total: 1, currentPage: 1, itemsPerPage: 25, items: [ask({ askSats: 12_582 })] });
    await render();
    expect(byTestId('orderbook-row-price')?.textContent?.trim()).toBe(`12${NBSP}582${NBSP}sats`);
    expect(byTestId('orderbook-row-usd')).toBeNull();
  });

  it('every row is listed; one without a payment address that reads as one has no Buy', async () => {
    const { fixture, render, httpMock } = await setupRendered(null);
    const items = [ask({ id: 'a', catNumber: 1 }), ask({ id: 'b', catNumber: 2, payTo: 'x' as never }), ask({ id: 'c', catNumber: 3 })];
    httpMock.expectOne((r) => r.url.endsWith('/api/v1/asks/25/1')).flush({ total: 3, currentPage: 1, itemsPerPage: 25, items });
    await render();
    const rows = [...fixture.nativeElement.querySelectorAll('[data-testid="orderbook-row"]')] as HTMLElement[];
    expect(rows.map((r) => [r.querySelector('[data-testid="orderbook-row-cat"]')?.textContent?.trim(), r.querySelector('[data-testid="orderbook-row-buy"]')?.textContent?.trim() ?? null]))
      .toEqual([['Cat #1', 'Buy'], ['Cat #2', null], ['Cat #3', 'Buy']]);
  });

  it('a bundle ask says how many cats it carries', async () => {
    const { render, byTestId, httpMock } = await setupRendered(null);
    httpMock
      .expectOne((r) => r.url.endsWith('/api/v1/asks/25/1'))
      .flush({ total: 1, currentPage: 1, itemsPerPage: 25, items: [ask({ cats: [42, 43, 44] })] });
    await render();
    expect(byTestId('orderbook-row-bundle')?.textContent?.trim()).toBe('bundle of 3 cats');
  });
});
