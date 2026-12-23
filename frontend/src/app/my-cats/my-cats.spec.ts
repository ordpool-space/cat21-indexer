/**
 * @test-kind unit
 * Real:   MyCats page and its template, OrdApiService.getAddressPolled, rxResourceFixed, OrdAddressNotice
 * Faked:  HttpClient -> HttpTestingController: cat21-ord /address answers 400 with the body ord.cat21.space sent on
 *         2026-12-11 for an address over its output limit (text/plain), or 503;
 *         WalletService -> WalletServiceStub; PendingCats -> left out of the template imports (its mempool feed is not
 *         under test)
 * Proves: the connected wallet's cats page shows the notice for a refused or busy /address instead of a cat count,
 *         with "Try again" only where it can help
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, input } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { WalletService } from 'ordpool-sdk';

import { environment } from '../../environments/environment';
import { CatGallery } from '../cat-gallery/cat-gallery';
import { OrdAddressNotice } from '../shared/ord-address-notice/ord-address-notice';
import { WalletConnect } from '../shared/wallet-connect/wallet-connect';
import { testWallet } from '../testing/test-wallet.fixtures';
import { WalletServiceStub } from '../testing/wallet.fixtures';
import { MyCats } from './my-cats';

@Component({ selector: 'app-pending-cats', template: '' })
class PendingCatsStub {
  readonly wallet = input<unknown>(null);
  readonly listed = input<readonly string[] | null>(null);
}

describe('MyCats: a refused or busy /address', () => {
  it.each([
    [400, 'address bc1p… has 83813 outputs, more than the limit of 10000 per request', 'too-many-outputs', false],
    [503, 'busy', 'busy', true],
  ])('/address answering %s shows the %s notice', async (status, body, problem, retry) => {
    const wallets = new WalletServiceStub();
    await TestBed.configureTestingModule({
      imports: [MyCats],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([]), { provide: WalletService, useValue: wallets }],
    })
      .overrideComponent(MyCats, { set: { imports: [CatGallery, OrdAddressNotice, PendingCatsStub, WalletConnect] } })
      .compileComponents();
    const fixture = TestBed.createComponent(MyCats);
    const http = TestBed.inject(HttpTestingController);
    const w = testWallet();
    wallets.connectedWalletSubject.next(w);
    fixture.detectChanges();
    http
      .expectOne(`${environment.ordExplorer}/address/${w.ordinalsAddress}`)
      .flush(body, { status, statusText: 'Error', headers: { 'content-type': 'text/plain' } });
    await fixture.whenStable();
    fixture.detectChanges();

    const q = (testid: string) => (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${testid}"]`);
    expect(q(`my-cats-error-${problem}`)).not.toBeNull();
    expect(q('my-cats-count')).toBeNull();
    expect(q('my-cats-error-retry') !== null).toBe(retry);
    fixture.destroy();
  });
});
