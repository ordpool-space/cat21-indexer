/**
 * @test-kind unit
 * Real:   Cat21AskService
 * Faked:  the backend's /api/v1/asks routes -> HttpTestingController (GET /api/v1/asks/cat/:n body captured from the backend, see the inline note)
 *         WalletService, Cat21SessionService -> hand-written stubs
 * Proves: an ask is published with the session headers, deleted by the seller, and read per cat with null for an unlisted one
 */
import { describe, expect, it, jest } from '@jest/globals';
import { provideHttpClient, HttpErrorResponse } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { BehaviorSubject, firstValueFrom, of, Subject } from 'rxjs';

import {
  Cat21Ask,
  KnownOrdinalWalletType,
  Network,
  WalletInfo,
  WalletService,
} from 'ordpool-sdk';

import { Cat21AskService, CreateAskError, PersistedCat21Ask } from './cat21-ask.service';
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

class Cat21SessionServiceStub {
  headersFor = jest.fn((address: string) =>
    of({
      'X-Cat21-Session-Address': address,
      'X-Cat21-Session-Valid-Until': '2099-01-01T00:00:00.000Z',
      'X-Cat21-Session-Signature': 'sig-base64',
    }),
  );
  clearFor = jest.fn();
  timeRefusalSentence = (address: string) => `time refused for ${address}`;
}

async function setup(): Promise<{
  service: Cat21AskService;
  walletService: WalletServiceStub;
  sessionService: Cat21SessionServiceStub;
  httpMock: HttpTestingController;
}> {
  const walletService = new WalletServiceStub();
  const sessionService = new Cat21SessionServiceStub();
  await TestBed.configureTestingModule({
    providers: [
      Cat21AskService,
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: WalletService, useValue: walletService },
      { provide: Cat21SessionService, useValue: sessionService },
    ],
  }).compileComponents();
  return {
    service: TestBed.inject(Cat21AskService),
    walletService,
    sessionService,
    httpMock: TestBed.inject(HttpTestingController),
  };
}

const publishArgs = () => ({
  catNumber: 42,
  cats: [42],
  askSats: 21_000,
  catTxid: 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df',
  catVout: 0,
});

/** Signing and posting run as promises: lets everything already settled go through. */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve));

describe('Cat21AskService.publishAsk', () => {

  it.each([
    ['accepts', (r: TestRequest) => r.flush({})],
    ['refuses', (r: TestRequest) => r.flush({ code: 'x', detail: 'y' }, { status: 400, statusText: 'Bad Request' })],
  ])('counts as sending from the signed session until the backend %s the post', async (_answer, answer) => {
    const { service, walletService, httpMock } = await setup();
    walletService.connectedWallet$.next(wallet);
    const ask = TestBed.inject(WalletAsk);
    const signed = new Subject<Record<string, string>>();
    jest.spyOn(TestBed.inject(Cat21SessionService), 'headersFor').mockReturnValue(signed as never);

    service.publishAsk(publishArgs()).subscribe({ error: () => undefined });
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
    await expect(firstValueFrom(service.publishAsk(publishArgs()))).rejects.toMatchObject({ code: 'wallet-not-connected' });
  });

  it('POSTs the ask DTO with session-token headers', async () => {
    const { service, walletService, sessionService, httpMock } = await setup();
    walletService.connectedWallet$.next(wallet);
    const persisted: PersistedCat21Ask = {
      id: 'uuid-1',
      catNumber: 42,
      cats: [42],
      network: 'mainnet',
      askSats: 21_000,
      payTo: WALLET_PAYMENT,
      catTxid: publishArgs().catTxid,
      catVout: 0,
      ordinalsAddress: WALLET_ORDINALS,
      signedAt: 0,
      signature: '',
      createdAt: '2026-07-25T12:00:00Z',
    } as PersistedCat21Ask;
    let result: PersistedCat21Ask | null = null;
    service.publishAsk(publishArgs()).subscribe({ next: (r) => { result = r; } });
    await turn();
    const req = httpMock.expectOne((r) => r.method === 'POST' && r.url.endsWith('/api/v1/asks'));
    expect(sessionService.headersFor).toHaveBeenCalledWith(WALLET_ORDINALS);
    expect(req.request.headers.get('X-Cat21-Session-Address')).toBe(WALLET_ORDINALS);
    expect(req.request.headers.get('X-Cat21-Session-Signature')).toBe('sig-base64');
    expect(req.request.body).toMatchObject({
      catNumber: 42,
      cats: [42],
      askSats: 21_000,
      ordinalsAddress: WALLET_ORDINALS,
      payTo: WALLET_PAYMENT,
    });
    req.flush(persisted);
    await turn();
    expect(result).toEqual(persisted);
    httpMock.verify();
  });

  it('maps backend {code, detail} onto CreateAskError', async () => {
    const { service, walletService, httpMock } = await setup();
    walletService.connectedWallet$.next(wallet);
    let caught: CreateAskError | null = null;
    service.publishAsk(publishArgs()).subscribe({
      next: () => {},
      error: (e: CreateAskError) => { caught = e; },
    });
    await turn();
    const req = httpMock.expectOne((r) => r.method === 'POST');
    req.flush({ code: 'cats-bundle-drift', detail: 'cats moved' }, { status: 400, statusText: 'Bad Request' });
    await turn();
    httpMock.verify();
    expect((caught as CreateAskError | null)?.code).toBe('cats-bundle-drift');
    expect((caught as CreateAskError | null)?.detail).toBe('cats moved');
  });

  it('a 429 says that nothing was changed, keeps the sign-in and sends nothing again', async () => {
    const { service, walletService, sessionService, httpMock } = await setup();
    walletService.connectedWallet$.next(wallet);
    let caught: CreateAskError | null = null;
    service.publishAsk(publishArgs()).subscribe({ next: () => {}, error: (e: CreateAskError) => { caught = e; } });
    await turn();
    httpMock.expectOne((r) => r.method === 'POST').flush(null, { status: 429, statusText: '' });
    await turn();
    httpMock.verify();
    expect((caught as CreateAskError | null)?.detail).toBe('Too many requests in the last minute, so nothing was changed. Wait a minute, then try again.');
    expect(sessionService.headersFor).toHaveBeenCalledTimes(1);
    expect(sessionService.clearFor).not.toHaveBeenCalled();
  });

  it('clears the cached session on a 401 from the backend guard', async () => {
    const { service, walletService, sessionService, httpMock } = await setup();
    walletService.connectedWallet$.next(wallet);
    let caught: CreateAskError | null = null;
    service.publishAsk(publishArgs()).subscribe({
      next: () => {},
      error: (e: CreateAskError) => { caught = e; },
    });
    await turn();
    const req = httpMock.expectOne((r) => r.method === 'POST');
    req.flush({ code: 'session-expired', detail: 'ISO past' }, { status: 401, statusText: 'Unauthorized' });
    await turn();
    httpMock.verify();
    expect((caught as CreateAskError | null)?.code).toBe('session-expired');
    expect((caught as CreateAskError | null)?.detail).toBe(`time refused for ${WALLET_ORDINALS}`);
    // One click, one request: nothing signs or sends again by itself.
    expect(sessionService.headersFor).toHaveBeenCalledTimes(1);
    expect(sessionService.clearFor).toHaveBeenCalledWith(WALLET_ORDINALS);
  });
});

describe('Cat21AskService.deleteAskForCat', () => {

  it('DELETEs the ask with session headers', async () => {
    const { service, walletService, sessionService, httpMock } = await setup();
    walletService.connectedWallet$.next(wallet);
    service.deleteAskForCat(42).subscribe({ next: () => {} });
    const req = httpMock.expectOne((r) => r.method === 'DELETE' && r.url.endsWith('/api/v1/asks/cat/42'));
    expect(sessionService.headersFor).toHaveBeenCalledWith(WALLET_ORDINALS);
    expect(req.request.headers.get('X-Cat21-Session-Address')).toBe(WALLET_ORDINALS);
    req.flush(null, { status: 204, statusText: 'No Content' });
    httpMock.verify();
  });

  it('a 429 says that nothing was changed', async () => {
    const { service, walletService, httpMock } = await setup();
    walletService.connectedWallet$.next(wallet);
    let caught: CreateAskError | null = null;
    service.deleteAskForCat(42).subscribe({ next: () => {}, error: (e: CreateAskError) => { caught = e; } });
    httpMock.expectOne((r) => r.method === 'DELETE').flush(null, { status: 429, statusText: '' });
    httpMock.verify();
    expect((caught as CreateAskError | null)?.detail).toBe('Too many requests in the last minute, so nothing was changed. Wait a minute, then try again.');
  });

  it('errors wallet-not-connected on delete when no wallet is present', async () => {
    const { service } = await setup();
    await expect(firstValueFrom(service.deleteAskForCat(42))).rejects.toMatchObject({ code: 'wallet-not-connected' });
  });
});

describe('Cat21AskService.getAskForCat', () => {

  // Body shape captured from the backend: GET /api/v1/asks/cat/:n answers
  // an unlisted cat with 200 and the JSON body `null`
  // (asks.controller.http.spec.ts pins it over HTTP).
  it('returns null for an unlisted cat (200, JSON null body)', async () => {
    const { service, httpMock } = await setup();
    let result: PersistedCat21Ask | null | undefined;
    service.getAskForCat(999).subscribe({ next: (r) => { result = r; } });
    const req = httpMock.expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/cat/999'));
    req.flush(null, { status: 200, statusText: 'OK' });
    expect(result).toBeNull();
    httpMock.verify();
  });

  it('surfaces an HTTP error as a CreateAskError, not as "not listed"', async () => {
    const { service, httpMock } = await setup();
    let error: unknown;
    service.getAskForCat(7).subscribe({ error: (e) => { error = e; } });
    const req = httpMock.expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/v1/asks/cat/7'));
    req.flush({ code: 'internal', detail: 'db down' }, { status: 500, statusText: 'Internal Server Error' });
    expect(error).toEqual({ code: 'internal', detail: 'db down' });
    httpMock.verify();
  });

  it('returns the ask on 200', async () => {
    const { service, httpMock } = await setup();
    const persisted = { id: 'x', catNumber: 42, cats: [42], askSats: 21_000, payTo: WALLET_PAYMENT, catTxid: 'ab'.repeat(32), catVout: 0, network: 'mainnet', ordinalsAddress: WALLET_ORDINALS, signedAt: 0, signature: '', createdAt: '2026-07-25T00:00:00Z' } as PersistedCat21Ask;
    let result: PersistedCat21Ask | null | undefined;
    service.getAskForCat(42).subscribe({ next: (r) => { result = r; } });
    const req = httpMock.expectOne((r) => r.method === 'GET');
    req.flush(persisted);
    expect(result).toEqual(persisted);
    httpMock.verify();
  });
});
