/**
 * @test-kind unit
 * Real:   Start with its template, the SDK's amount formats
 * Faked:  the backend answers (HttpTestingController)
 * Proves: the total of Cat Work reads like every other amount on the site
 */
import { describe, it, expect } from '@jest/globals';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { Start } from './start';

describe('Start', () => {
  it('prints the Proof of Cat Work in sat, grouped with no-break spaces, and in BTC', async () => {
    TestBed.configureTestingModule({
      imports: [Start],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const fixture = TestBed.createComponent(Start);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne((r) => r.url.endsWith('/api/status')).flush({ totalCats: 63_786, lastSyncedCatNumber: 63_785, proofOfCatWork: 468_402_609 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const line = [...(fixture.nativeElement as HTMLElement).querySelectorAll('p')].find((p) => p.textContent?.includes('Proof of Cat Work'));
    expect(line?.textContent).toContain('468\u00a0402\u00a0609\u00a0sat');
    expect(line?.textContent).toContain('(4.68\u00a0402\u00a0609\u00a0BTC)');
  });
});
