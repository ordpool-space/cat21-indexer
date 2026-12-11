/**
 * @test-kind unit
 * Real:   Address page and its template, OrdApiService, rxResourceFixed, OrdAddressNotice, ordAddressProblem,
 *         Angular HttpClient
 * Faked:  ord's HTTP answer -> HttpTestingController. The 400 body is the one ord.cat21.space returned for the genesis
 *         address on 2026-12-11 (text/plain); 503 and 504 are cat21-ord's concurrency and time limits
 * Proves: an address with more outputs than ord lists at once says so, without a retry and without an empty cat list;
 *         503 and 504 say ord is busy and offer "Try again", which asks ord again and then shows the cats; any other
 *         failure (another 400, a 500, the network) says the cats could not be loaded and offers "Try again"
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { environment } from '../../environments/environment';
import { Address } from './address';

const GENESIS = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const TOO_MANY = `address ${GENESIS} has 83813 outputs, more than the limit of 10000 per request`;
const URL = `${environment.ordExplorer}/address/${GENESIS}`;

describe('Address page: ord refusing or failing to list an address', () => {
  let fixture: ComponentFixture<Address>;
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [Address],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();
    fixture = TestBed.createComponent(Address);
    fixture.componentRef.setInput('address', GENESIS);
    http = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
  });

  afterEach(() => http.verify());

  const el = (testid: string) => fixture.nativeElement.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null;

  async function answer(status: number, body: string | object, statusText = 'Error') {
    http.expectOne(URL).flush(body, { status, statusText, headers: { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' } });
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('400 "more outputs than the limit": says so, offers no retry, shows no cat list', async () => {
    await answer(400, TOO_MANY, 'Bad Request');
    expect(el('address-error-too-many-outputs')?.textContent?.trim()).toBe('This address has more outputs than we can list at once.');
    expect(el('address-error-too-many-outputs')?.getAttribute('role')).toBe('alert');
    expect(el('address-error-retry')).toBeNull();
    expect(el('address-cat-count')).toBeNull();
  });

  it.each([
    [503, 'Service Unavailable'],
    [504, 'Gateway Timeout'],
  ])('%s: ord is busy, "Try again" asks again and then shows the cats', async (status, statusText) => {
    await answer(status, 'busy', statusText);
    expect(el('address-error-busy')?.textContent).toContain('Our ord index is busy right now.');
    expect(el('address-cat-count')).toBeNull();
    el('address-error-retry')?.click();
    fixture.detectChanges();
    await answer(200, { cats: ['a'], cat_numbers: [42] }, 'OK');
    expect(el('address-error-busy')).toBeNull();
    expect(el('address-cat-count')?.textContent?.trim()).toBe('Cats (1)');
  });

  it.each([
    [400, 'invalid address'],
    [500, 'boom'],
  ])('%s with another body: the cats could not be loaded, with "Try again"', async (status, body) => {
    await answer(status, body);
    expect(el('address-error-failed')?.textContent).toContain("Couldn't load the cats for this address.");
    expect(el('address-error-retry')?.textContent?.trim()).toBe('Try again');
  });

  it('a network error: the cats could not be loaded, with "Try again"', async () => {
    http.expectOne(URL).error(new ProgressEvent('error'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el('address-error-failed')).not.toBeNull();
    expect(el('address-error-retry')).not.toBeNull();
  });
});
