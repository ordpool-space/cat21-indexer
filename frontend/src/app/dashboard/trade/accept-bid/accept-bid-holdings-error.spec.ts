/**
 * @test-kind unit
 * Real:   AcceptBid with its real template and children; CatUtxoLookupService, OrdApiService, rxResourceFixed,
 *         OrdAddressNotice; the SDK Cat21AcceptBidOrchestrator
 * Faked:  HttpClient -> HttpTestingController: cat21-ord /address for the seller's holdings answers 400 with the body
 *         ord.cat21.space sent on 2026-12-11 for an address over its output limit (text/plain), or 503 / 504;
 *         WalletService -> WalletServiceStub; ActivatedRoute -> query params; the broadcast port -> jest.fn()
 * Proves: a holdings lookup that ord refuses or cannot serve shows its notice in the cat field, never "No cats at this
 *         wallet's ordinals address" and never a cat picker; "Try again" appears where trying again can help (503, 504)
 */
import { describe, it, expect } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { Cat21AcceptBidOrchestrator, Network, WalletService } from 'ordpool-sdk';

import { environment } from '../../../../environments/environment';
import { cat21Config } from '../../../shared/sdk-tokens';
import { oneCatUtxo, quietOpenSends } from '../../../testing/orchestrator-ports.fixtures';
import { testWallet } from '../../../testing/test-wallet.fixtures';
import { WalletServiceStub } from '../../../testing/wallet.fixtures';
import { AcceptBid } from './accept-bid';

const TOO_MANY = 'address bc1p… has 83813 outputs, more than the limit of 10000 per request';

describe('AcceptBid: a failed holdings lookup is not an empty wallet', () => {
  it.each([
    [400, TOO_MANY, 'too-many-outputs', 'This address has more outputs than we can list at once.'],
    [503, 'busy', 'busy', 'Our ord index is busy right now.'],
    [504, 'timeout', 'busy', 'Our ord index is busy right now.'],
  ])('/address answering %s: the cat field says why', async (status, body, problem, sentence) => {
    const orchestrator = new Cat21AcceptBidOrchestrator({
      broadcast: async () => ({ txid: 'x', channel: 'mempool' }),
      txStatus: async () => 'missing',
      openSends: quietOpenSends(),
      network: Network.Mainnet,
      catUtxoContent: { inspectCatUtxo: async (outpoint: string) => oneCatUtxo(outpoint) },
    });
    const wallets = new WalletServiceStub();
    await TestBed.configureTestingModule({
      imports: [AcceptBid],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: Cat21AcceptBidOrchestrator, useValue: orchestrator },
        { provide: WalletService, useValue: wallets },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParams: {} } } },
        { provide: cat21Config, useValue: { ordApiUrl: 'http://test-ord/', cat21OrdApiUrl: 'http://test-cat21-ord/', mempoolApiUrl: 'http://test-mempool' } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(AcceptBid);
    const http = TestBed.inject(HttpTestingController);
    fixture.detectChanges();

    const w = testWallet();
    wallets.connectedWalletSubject.next(w);
    fixture.detectChanges();
    http
      .expectOne(`${environment.ordExplorer}/address/${w.ordinalsAddress}`)
      .flush(body, { status, statusText: 'Error', headers: { 'content-type': 'text/plain' } });
    await fixture.whenStable();
    fixture.detectChanges();

    const q = (testid: string) => (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${testid}"]`);
    expect(q(`accept-bid-holdings-error-${problem}`)?.textContent).toContain(sentence);
    expect(q('accept-bid-no-cats')).toBeNull();
    expect(q('accept-bid-cat-picker')).toBeNull();
    expect(q('accept-bid-holdings-error-retry') !== null).toBe(problem === 'busy');
  });
});
