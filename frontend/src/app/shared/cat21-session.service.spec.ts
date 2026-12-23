/**
 * @test-kind unit
 * Real:   Cat21SessionService
 * Faked:  WalletService.signMessage -> jest.fn() returning a fixed signature
 * Proves: a session is signed once and reused while valid, re-signed inside the refresh window or over a malformed cache entry, and refused without a wallet or for another wallet's address
 */
import { jest } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom, of } from 'rxjs';
import { WalletService } from 'ordpool-sdk';

import { Cat21SessionService } from './cat21-session.service';

const ADDR = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9';
const KEY = `cat21-session-${ADDR}`;

function makeWallet(overrides: Record<string, unknown> = {}) {
  return {
    connectedWallet$: { getValue: () => ({ ordinalsAddress: ADDR }) },
    signMessage: jest.fn().mockReturnValue(of({ signature: 'fresh-sig' })),
    network: 'mainnet',
    ...overrides,
  };
}

function setup(wallet: unknown): Cat21SessionService {
  TestBed.configureTestingModule({
    providers: [Cat21SessionService, { provide: WalletService, useValue: wallet }],
  });
  return TestBed.inject(Cat21SessionService);
}

describe('Cat21SessionService', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('signs a fresh session and returns the three headers when nothing is cached', async () => {
    const wallet = makeWallet();
    const service = setup(wallet);

    const headers = await firstValueFrom(service.headersFor(ADDR));

    expect(headers['X-Cat21-Session-Address']).toBe(ADDR);
    expect(headers['X-Cat21-Session-Signature']).toBe('fresh-sig');
    expect(headers['X-Cat21-Session-Valid-Until']).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(wallet.signMessage).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(KEY)).toBeTruthy(); // cached for reuse
  });

  it('asks the wallet to sign exactly this text, character by character', async () => {
    const wallet = makeWallet();
    const headers = await firstValueFrom(setup(wallet).headersFor(ADDR));

    // Written out, not built with the SDK: the backend rebuilds the same text,
    // and a session signed over any other one is refused.
    expect(wallet.signMessage).toHaveBeenCalledWith({
      address: ADDR,
      message: `Sign in to the CAT-21 orderbook at cat21.space with bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9 until ${headers['X-Cat21-Session-Valid-Until']}. Until then this site can create, change and withdraw asks and bids for this address. Only sign this on cat21.space.`,
      network: 'mainnet',
    });
  });

  it('signs a session for 23 hours, an hour below what the backend accepts', async () => {
    const before = Date.now();
    const headers = await firstValueFrom(setup(makeWallet()).headersFor(ADDR));
    const lasts = Date.parse(headers['X-Cat21-Session-Valid-Until']) - before;
    expect(lasts).toBeGreaterThanOrEqual(23 * 3_600_000);
    expect(lasts).toBeLessThan(23 * 3_600_000 + 60_000);
  });

  it.each([
    ['with an hour left', 1],
    ['signed for 24 hours a moment ago', 24],
  ])('reuses a cached session %s without prompting the wallet', async (_label, hours) => {
    const wallet = makeWallet();
    const validUntilIso = new Date(Date.now() + hours * 3_600_000).toISOString();
    localStorage.setItem(KEY, JSON.stringify({ address: ADDR, validUntilIso, signature: 'cached-sig' }));
    const service = setup(wallet);

    const headers = await firstValueFrom(service.headersFor(ADDR));

    expect(headers['X-Cat21-Session-Signature']).toBe('cached-sig');
    expect(wallet.signMessage).not.toHaveBeenCalled();
  });

  it('re-signs when the cached session is inside the 60s refresh grace window', async () => {
    const wallet = makeWallet();
    const nearlyExpired = new Date(Date.now() + 30_000).toISOString();
    localStorage.setItem(KEY, JSON.stringify({ address: ADDR, validUntilIso: nearlyExpired, signature: 'stale' }));
    const service = setup(wallet);

    const headers = await firstValueFrom(service.headersFor(ADDR));

    expect(headers['X-Cat21-Session-Signature']).toBe('fresh-sig');
    expect(wallet.signMessage).toHaveBeenCalledTimes(1);
  });

  it('a refusal for the time: a saved sign-in is asked for anew, one signed for this very attempt means the clock is wrong', async () => {
    const wallet = makeWallet();
    const saved = new Date(Date.now() + 3_600_000).toISOString();
    localStorage.setItem(KEY, JSON.stringify({ address: ADDR, validUntilIso: saved, signature: 'cached-sig' }));
    const service = setup(wallet);

    await firstValueFrom(service.headersFor(ADDR));
    expect(service.timeRefusalSentence(ADDR)).toBe('Your saved sign-in is not valid any more. Try again to sign in once more.');
    service.clearFor(ADDR);
    expect(wallet.signMessage).not.toHaveBeenCalled();

    await firstValueFrom(service.headersFor(ADDR));
    expect(wallet.signMessage).toHaveBeenCalledTimes(1);
    expect(service.timeRefusalSentence(ADDR)).toBe("Your computer's clock seems to be wrong, so this sign-in was not accepted. Set the clock and try again.");

    // Accepted and used again from the cache: no longer signed for this attempt.
    await firstValueFrom(service.headersFor(ADDR));
    expect(wallet.signMessage).toHaveBeenCalledTimes(1);
    expect(service.timeRefusalSentence(ADDR)).toBe('Your saved sign-in is not valid any more. Try again to sign in once more.');
  });

  it('errors when no wallet is connected', async () => {
    const service = setup(makeWallet({ connectedWallet$: { getValue: () => null } }));
    await expect(firstValueFrom(service.headersFor(ADDR))).rejects.toThrow('wallet-not-connected');
  });

  it('errors when the connected wallet controls a different address', async () => {
    const service = setup(makeWallet({ connectedWallet$: { getValue: () => ({ ordinalsAddress: 'bc1p-someone-else' }) } }));
    await expect(firstValueFrom(service.headersFor(ADDR))).rejects.toThrow(/controls bc1p-someone-else, not/);
  });

  it('clearFor removes the cached session', () => {
    localStorage.setItem(KEY, JSON.stringify({ address: ADDR, validUntilIso: 'x', signature: 's' }));
    const service = setup(makeWallet());
    service.clearFor(ADDR);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('treats a malformed cache entry as absent and re-signs', async () => {
    const wallet = makeWallet();
    localStorage.setItem(KEY, '{not-valid-json');
    const service = setup(wallet);

    const headers = await firstValueFrom(service.headersFor(ADDR));

    expect(headers['X-Cat21-Session-Signature']).toBe('fresh-sig');
    expect(wallet.signMessage).toHaveBeenCalledTimes(1);
  });
});
