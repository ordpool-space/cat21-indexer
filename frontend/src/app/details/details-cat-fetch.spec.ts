/**
 * @test-kind unit
 * Real:   Details component, CatUtxoLookupService (the target lookup the sell flow uses)
 * Faked:  ApiService -> counting stub of GET /api/cat/:n (the CatDto fields the page and the lookup read: catNumber, txHash)
 *         OrdApiService -> stub; getInscription records the inscription id the lookup asks ord for and answers nothing
 *         WalletService, Cat21ListingService, Cat21BidsService -> stubs; HttpClient -> HttpTestingController (electrs)
 * Proves: the cat page asks the indexer for its cat once, and the target lookup starts from that cat's mint txHash;
 *         without a cat (404) the lookup does not start
 *
 * SEAM TEST, load-bearing: the page and the lookup service each used to fetch
 * the cat; this pins that the page hands its loaded cat to the lookup.
 */
import { jest, describe, it, expect, afterEach } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { EMPTY, Observable, of, throwError } from 'rxjs';

import { UtxoContentScanner, WalletService } from 'ordpool-sdk';

import { Details } from './details';
import { ApiService } from '../shared/cat21-api';
import { Cat21BidsService } from '../shared/cat21-bids.service';
import { Cat21ListingService } from '../shared/cat21-listing.service';
import { OrdApiService } from '../shared/ord-api.service';
import { cat21Config } from '../shared/sdk-tokens';
import { WalletServiceStub } from '../testing/wallet.fixtures';

const MINT_TXID = 'AB'.repeat(32);

async function mount(answer: (n: number) => Observable<unknown>) {
  const api = {
    catsControllerGetCatByNumber: jest.fn((n: number) => answer(n)),
    catsControllerGetStatus: jest.fn(() => of({ lastSyncedCatNumber: 100_000 } as unknown)),
  };
  const ordApi = {
    getInscription: jest.fn((_: string) => EMPTY),
    getOutput: jest.fn(() => EMPTY),
    getCurrentOwner: jest.fn(() => EMPTY),
    getCatsAtOutput: jest.fn(() => of([])),
  };
  TestBed.configureTestingModule({
    imports: [Details],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: ApiService, useValue: api },
      { provide: OrdApiService, useValue: ordApi },
      { provide: WalletService, useValue: new WalletServiceStub() },
      { provide: Cat21ListingService, useValue: { getListingForCat: jest.fn(() => of(null)), publishListing: jest.fn() } },
      { provide: Cat21BidsService, useValue: { getBidsForOutpoint: jest.fn(() => of([])), deleteBid: jest.fn() } },
      // The coin read for a listing runs only for the owner; these pages have none.
      { provide: UtxoContentScanner, useValue: { inspectCatUtxo: jest.fn() } },
      { provide: cat21Config, useValue: { mempoolApiUrl: 'http://test-mempool', ordApiUrl: 't', cat21OrdApiUrl: 't' } },
    ],
  });
  TestBed.overrideComponent(Details, { set: { template: '', imports: [] } });
  await TestBed.compileComponents();
  const fixture = TestBed.createComponent(Details);
  fixture.componentRef.setInput('catNumber', 42);
  // Let the cat resource resolve and the effect that starts the target
  // lookup run (no whenStable: a pending test HTTP request keeps it open).
  for (let i = 0; i < 10; i++) {
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
  }
  return { fixture, api, ordApi };
}

afterEach(() => TestBed.resetTestingModule());

describe('Details: the cat is fetched once per page', () => {
  it('asks the indexer for the cat once, and the target lookup starts from its mint txHash', async () => {
    const { api, ordApi } = await mount((n) => of({ catNumber: n, txHash: MINT_TXID }));
    expect(api.catsControllerGetCatByNumber.mock.calls).toEqual([[42]]);
    // The lookup's first ord round-trip uses the txHash of the cat the page loaded.
    expect(ordApi.getInscription.mock.calls).toEqual([[`${MINT_TXID.toLowerCase()}i0`]]);
  });

  it('a cat that is not found is asked for once, and the target lookup does not start', async () => {
    const { api, ordApi } = await mount(() => throwError(() => new Error('404')));
    expect(api.catsControllerGetCatByNumber.mock.calls).toEqual([[42]]);
    expect(ordApi.getInscription).not.toHaveBeenCalled();
  });
});
