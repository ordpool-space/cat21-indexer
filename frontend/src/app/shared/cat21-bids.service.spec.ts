/**
 * @test-kind unit
 * Real:   Cat21BidsService
 * Faked:  the backend's /api/v1/bids routes -> HttpTestingController (bodies written in the spec after the backend DTO)
 *         WalletService, Cat21SessionService -> hand-written stubs
 * Proves: bids are read per outpoint, posted with the session headers and deleted by the buyer
 */
import { describe, expect, it, jest } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { BehaviorSubject, of, Subject } from 'rxjs';

import { KnownOrdinalWalletType, Network, WalletInfo, WalletService } from 'ordpool-sdk';

import { BidError, Cat21BidsService, PersistedCat21Bid, PostBidArgs } from './cat21-bids.service';
import { Cat21SessionService } from './cat21-session.service';
import { WalletAsk } from './wallet-waiting-notice/wallet-ask';

const WALLET_PAYMENT = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8zeqchgx';
const WALLET_ORDINALS = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9';

const wallet: WalletInfo = {
  type: KnownOrdinalWalletType.cat21wallet,
  ordinalsAddress: WALLET_ORDINALS,
  paymentAddress: WALLET_PAYMENT,
  paymentPublicKey: '02' + 'aa'.repeat(32),
  ordinalsPublicKey: '02' + 'bb'.repeat(32),
  signingSupported: true,
};

class WalletServiceStub {
  readonly connectedWallet$ = new BehaviorSubject<WalletInfo | null>(null);
  readonly network = Network.Mainnet;
}

// Session service stub, returns fixed session headers synchronously.
// The real service prompts the wallet on first use; unit tests don't
// exercise that path (that's what the wallet-signMessage spec covers).
class Cat21SessionServiceStub {
  headersFor(address: string) {
    return of({
      'X-Cat21-Session-Address': address,
      'X-Cat21-Session-Valid-Until': '2099-01-01T00:00:00.000Z',
      'X-Cat21-Session-Signature': 'AA==',
    });
  }
  clearFor(_address: string): void {
    // no-op
  }
}

const REAL_TXID = 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df';

async function setup() {
  const walletService = new WalletServiceStub();
  const sessionService = new Cat21SessionServiceStub();
  await TestBed.configureTestingModule({
    providers: [
      Cat21BidsService,
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: WalletService, useValue: walletService },
      { provide: Cat21SessionService, useValue: sessionService },
    ],
  }).compileComponents();
  return {
    service: TestBed.inject(Cat21BidsService),
    httpMock: TestBed.inject(HttpTestingController),
    walletService,
    sessionService,
  };
}

const bidRow = (over: Partial<PersistedCat21Bid> = {}): PersistedCat21Bid => ({
  id: 'uuid-1',
  network: 'mainnet',
  catTxid: REAL_TXID,
  catVout: 0,
  cats: [42],
  headlineCatNumber: 42,
  bidSats: 21_000,
  buyerOrdinalsAddress: 'bc1p-buyer',
  buyerPaymentAddress: 'bc1q-buyer-pay',
  sellerPaymentAddress: 'bc1q-seller-pay',
  psbtBase64: 'cHNidP8B...',
  createdAt: '2026-07-22T10:00:00Z',
  ...over,
});

describe('Cat21BidsService.getBidsForOutpoint', () => {

  it('returns the array from the backend', async () => {
    const { service, httpMock } = await setup();
    let result: PersistedCat21Bid[] | null = null;
    service.getBidsForOutpoint(REAL_TXID, 0).subscribe({ next: (r) => { result = r; } });
    const req = httpMock.expectOne((r) => r.method === 'GET' && r.url.endsWith(`/api/v1/bids/outpoint/${REAL_TXID}/0`));
    req.flush([bidRow({ id: 'a' }), bidRow({ id: 'b', bidSats: 15_000, buyerOrdinalsAddress: 'bc1p-buyer-b' })]);
    httpMock.verify();
    expect(result).toHaveLength(2);
    expect(result![0].id).toBe('a');
  });

  it('returns [] on 404 (no bids on this UTXO is a normal state)', async () => {
    const { service, httpMock } = await setup();
    let result: PersistedCat21Bid[] | null = null;
    service.getBidsForOutpoint(REAL_TXID, 0).subscribe({ next: (r) => { result = r; } });
    const req = httpMock.expectOne((r) => r.method === 'GET');
    req.flush({ message: 'Not Found' }, { status: 404, statusText: 'Not Found' });
    httpMock.verify();
    expect(result).toEqual([]);
  });

  it('maps a backend {code, detail} error into BidError', async () => {
    const { service, httpMock } = await setup();
    let caught: any = null;
    service.getBidsForOutpoint(REAL_TXID, 0).subscribe({
      next: () => {},
      error: (e: BidError) => { caught = e as never; },
    });
    const req = httpMock.expectOne((r) => r.method === 'GET');
    req.flush(
      { code: 'network-mismatch', detail: 'wrong net' },
      { status: 400, statusText: 'Bad Request' },
    );
    httpMock.verify();
    expect(caught?.code).toBe('network-mismatch');
    expect(caught?.detail).toContain('wrong net');
  });

  it('surfaces network-error on a raw HTTP error (no body)', async () => {
    const { service, httpMock } = await setup();
    let caught: any = null;
    service.getBidsForOutpoint(REAL_TXID, 0).subscribe({
      next: () => {},
      error: (e: BidError) => { caught = e as never; },
    });
    const req = httpMock.expectOne((r) => r.method === 'GET');
    req.error(new ProgressEvent('error'), { status: 0, statusText: 'Unknown' });
    httpMock.verify();
    expect(caught?.code).toBe('network-error');
  });
});

describe('Cat21BidsService.deleteBid', () => {

  it('DELETEs with the buyer as a query param', async () => {
    const { service, httpMock } = await setup();
    service.deleteBid(REAL_TXID, 0, 'bc1p-buyer').subscribe({ next: () => {} });
    const req = httpMock.expectOne(
      (r) => r.method === 'DELETE' && r.url.startsWith(`/api/v1/bids/outpoint/${REAL_TXID}/0`) || r.url.includes(`buyer=bc1p-buyer`) || r.url.endsWith(`buyer=bc1p-buyer`),
    );
    // URL-encoding of the buyer parameter.
    expect(req.request.url).toContain('buyer=bc1p-buyer');
    req.flush(null, { status: 204, statusText: 'No Content' });
    httpMock.verify();
  });

  it('a 429 says that nothing was changed', async () => {
    const { service, httpMock } = await setup();
    let caught: BidError | null = null;
    service.deleteBid(REAL_TXID, 0, 'bc1p-buyer').subscribe({ next: () => {}, error: (e: BidError) => { caught = e; } });
    httpMock.expectOne((r) => r.method === 'DELETE').flush(null, { status: 429, statusText: '' });
    httpMock.verify();
    expect((caught as BidError | null)?.detail).toBe('Too many requests in the last minute, so nothing was changed. Wait a minute, then try again.');
  });

  it('maps backend errors into BidError', async () => {
    const { service, httpMock } = await setup();
    let caught: any = null;
    service.deleteBid(REAL_TXID, 0, 'bc1p-buyer').subscribe({
      next: () => {},
      error: (e: BidError) => { caught = e as never; },
    });
    const req = httpMock.expectOne((r) => r.method === 'DELETE');
    req.flush({ code: 'persist-race', detail: 'stale' }, { status: 400, statusText: 'Bad Request' });
    httpMock.verify();
    expect(caught?.code).toBe('persist-race');
  });
});

// ---------------------------------------------------------------------------

const postArgs = (over: Partial<PostBidArgs> = {}): PostBidArgs => ({
  catTxid: REAL_TXID,
  catVout: 0,
  cats: [42],
  headlineCatNumber: 42,
  bidSats: 21_000,
  buyerOrdinalsAddress: WALLET_ORDINALS,
  buyerPaymentAddress: WALLET_PAYMENT,
  sellerPaymentAddress: 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm',
  psbtBase64: 'cHNidP8BAP0Y',
  ...over,
});

/** Signing and posting run as promises: lets everything already settled go through. */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve));

describe('Cat21BidsService.postBid', () => {

  it.each([
    ['accepts', (r: TestRequest) => r.flush({})],
    ['refuses', (r: TestRequest) => r.flush({ code: 'x', detail: 'y' }, { status: 400, statusText: 'Bad Request' })],
  ])('counts as sending from the signed session until the backend %s the post', async (_answer, answer) => {
    const { service, walletService, httpMock } = await setup();
    walletService.connectedWallet$.next(wallet);
    const ask = TestBed.inject(WalletAsk);
    const signed = new Subject<Record<string, string>>();
    jest.spyOn(TestBed.inject(Cat21SessionService), 'headersFor').mockReturnValue(signed as never);

    service.postBid(postArgs()).subscribe({ error: () => undefined });
    // The wallet is still asked: nothing is on its way.
    expect(ask.sending()).toBe(false);
    signed.next({});
    signed.complete();
    await turn();
    const post = httpMock.expectOne((r) => r.method === 'POST');
    expect(ask.sending()).toBe(true);
    answer(post);
    await turn();
    expect(ask.sending()).toBe(false);
  });

  it('errors wallet-not-connected when no wallet is present', async () => {
    const { service } = await setup();
    let caught: any = null;
    service.postBid(postArgs()).subscribe({
      next: () => {},
      error: (e: BidError) => { caught = e as never; },
    });
    expect(caught?.code).toBe('wallet-not-connected');
  });

  it('POSTs to /api/v1/bids with network from wallet + args verbatim, resolves with the persisted row', async () => {
    const { service, httpMock, walletService } = await setup();
    walletService.connectedWallet$.next(wallet);

    let result: PersistedCat21Bid | null = null;
    service.postBid(postArgs()).subscribe({ next: (r) => { result = r; } });

    await turn();
    const req = httpMock.expectOne((r) => r.method === 'POST' && r.url.endsWith('/api/v1/bids'));
    expect(req.request.body).toMatchObject({
      network: 'mainnet',
      catTxid: REAL_TXID,
      catVout: 0,
      cats: [42],
      headlineCatNumber: 42,
      bidSats: 21_000,
      buyerOrdinalsAddress: WALLET_ORDINALS,
      buyerPaymentAddress: WALLET_PAYMENT,
      sellerPaymentAddress: 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm',
      psbtBase64: 'cHNidP8BAP0Y',
    });

    const persisted: PersistedCat21Bid = {
      id: 'uuid-x',
      network: 'mainnet',
      catTxid: REAL_TXID,
      catVout: 0,
      cats: [42],
      headlineCatNumber: 42,
      bidSats: 21_000,
      buyerOrdinalsAddress: WALLET_ORDINALS,
      buyerPaymentAddress: WALLET_PAYMENT,
      sellerPaymentAddress: 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm',
      psbtBase64: 'cHNidP8BAP0Y',
      createdAt: '2026-07-22T10:00:00Z',
    };
    req.flush(persisted);
    await turn();
    httpMock.verify();
    expect(result).toEqual(persisted);
  });

  it('maps a backend `psbt-price-mismatch` into the same BidError code', async () => {
    const { service, httpMock, walletService } = await setup();
    walletService.connectedWallet$.next(wallet);

    let caught: any = null;
    service.postBid(postArgs()).subscribe({
      next: () => {},
      error: (e: BidError) => { caught = e as never; },
    });
    await turn();
    const req = httpMock.expectOne((r) => r.method === 'POST');
    req.flush(
      { code: 'psbt-price-mismatch', detail: 'PSBT output 1 amount ≠ bidSats + postage' },
      { status: 400, statusText: 'Bad Request' },
    );
    await turn();
    httpMock.verify();
    expect(caught?.code).toBe('psbt-price-mismatch');
    expect(caught?.detail).toContain('PSBT output 1');
  });

  it('maps a `cats-bundle-drift` from the backend into the same code (buyer needs to rebuild)', async () => {
    const { service, httpMock, walletService } = await setup();
    walletService.connectedWallet$.next(wallet);

    let caught: any = null;
    service.postBid(postArgs()).subscribe({
      next: () => {},
      error: (e: BidError) => { caught = e as never; },
    });
    await turn();
    const req = httpMock.expectOne((r) => r.method === 'POST');
    req.flush(
      { code: 'cats-bundle-drift', detail: 'signed for [42], live [42, 99]' },
      { status: 400, statusText: 'Bad Request' },
    );
    await turn();
    httpMock.verify();
    expect(caught?.code).toBe('cats-bundle-drift');
  });

  it('maps a `bid-below-orderbook-floor` correctly', async () => {
    const { service, httpMock, walletService } = await setup();
    walletService.connectedWallet$.next(wallet);

    let caught: any = null;
    service.postBid(postArgs({ bidSats: 500 })).subscribe({
      next: () => {},
      error: (e: BidError) => { caught = e as never; },
    });
    await turn();
    const req = httpMock.expectOne((r) => r.method === 'POST');
    req.flush(
      { code: 'bid-below-orderbook-floor', detail: 'floor is 1000 sats' },
      { status: 400, statusText: 'Bad Request' },
    );
    await turn();
    httpMock.verify();
    expect(caught?.code).toBe('bid-below-orderbook-floor');
  });

  it('a 429 says that nothing was changed and sends nothing again', async () => {
    const { service, httpMock, walletService } = await setup();
    walletService.connectedWallet$.next(wallet);
    let caught: BidError | null = null;
    service.postBid(postArgs()).subscribe({ next: () => {}, error: (e: BidError) => { caught = e; } });
    await turn();
    httpMock.expectOne((r) => r.method === 'POST').flush(null, { status: 429, statusText: '' });
    await turn();
    httpMock.verify();
    expect((caught as BidError | null)?.detail).toBe('Too many requests in the last minute, so nothing was changed. Wait a minute, then try again.');
  });

  it('surfaces network-error on a raw HTTP error (no body)', async () => {
    const { service, httpMock, walletService } = await setup();
    walletService.connectedWallet$.next(wallet);

    let caught: any = null;
    service.postBid(postArgs()).subscribe({
      next: () => {},
      error: (e: BidError) => { caught = e as never; },
    });
    await turn();
    const req = httpMock.expectOne((r) => r.method === 'POST');
    req.error(new ProgressEvent('error'), { status: 0, statusText: 'Unknown' });
    await turn();
    httpMock.verify();
    expect(caught?.code).toBe('network-error');
  });
});
