/**
 * @test-kind unit
 * Real:   Start with its template, the SDK's amount formats
 * Faked:  the backend answers (HttpTestingController), the BTC/USD rate
 * Proves: the total of Cat Work reads like every other amount on the site
 */
import { describe, it, expect } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { PriceService } from '../shared/price.service';
import { Start } from './start';

describe('Start', () => {
  it.each([[100_000, '468 402 609 sats ($468,402.61)'], [null, '468 402 609 sats']])('prints the Proof of Cat Work with one BTC at %s dollars', async (btcUsd, amount) => {
    TestBed.configureTestingModule({
      imports: [Start],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting(), { provide: PriceService, useValue: { getBtcUsd: () => of(btcUsd) } }],
    });
    const fixture = TestBed.createComponent(Start);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne((r) => r.url.endsWith('/api/status')).flush({ totalCats: 63_786, lastSyncedCatNumber: 63_785, proofOfCatWork: 468_402_609 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const line = [...(fixture.nativeElement as HTMLElement).querySelectorAll('p')].find((p) => p.textContent?.includes('Proof of Cat Work'));
    expect(line?.textContent?.replace(/[\s\u00a0]+/g, ' ')).toContain(`Proof of Cat Work: ${amount}, 4.68402609 BTC. What is this?`);
  });
});
