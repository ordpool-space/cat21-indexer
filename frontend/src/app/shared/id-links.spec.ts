/**
 * @test-kind unit
 * Real:   OutpointLink and AddressLink, the shortening pipe, the router's href
 * Proves: a shortened coin or address carries its full value in the title, for
 *         a mouse, and links to the page that shows it, for a finger
 */
import { provideZonelessChangeDetection, Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, it, expect, beforeEach } from '@jest/globals';

import { environment } from '../../environments/environment';
import { AddressLink } from './address-link';
import { OutpointLink } from './outpoint-link';

/** The mint of cat #0. */
const TXID = '98316dcb21daaa221865208fe0323616ee6dd84e6020b78bc6908e914ac03892';
const ADDRESS = 'bc1p85ra9kv6a48yvk4mq4hx08wxk6t32tdjw9ylahergexkymsc3uwsdrx6sh';

async function link<T>(component: Type<T>, inputs: Record<string, unknown>): Promise<{ a: HTMLAnchorElement; code: HTMLElement }> {
  const fixture = TestBed.createComponent(component);
  for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
  await fixture.whenStable();
  const a = (fixture.nativeElement as HTMLElement).querySelector('a')!; // why: the template always renders the link
  return { a, code: a.querySelector('code')! }; // why: and the code inside it
}

describe('a shortened id leads to its full value', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), provideRouter([])] });
  });

  it('a coin: only the txid is cut, the output number stays whole', async () => {
    const { a, code } = await link(OutpointLink, { txid: TXID, vout: 12, testid: 'coin' });
    expect(code.textContent).toBe('98316dcb…4ac03892:12');
    expect(code.title).toBe(`${TXID}:12`);
    expect(code.dataset['testid']).toBe('coin');
    expect(a.getAttribute('href')).toBe(`${environment.ordpoolExplorer}/tx/${TXID}`);
    expect(a.target).toBe('_blank');
  });

  it('an address: opens its page here, in a new tab, so a form keeps its entries', async () => {
    const { a, code } = await link(AddressLink, { address: ADDRESS });
    expect(code.textContent).toBe('bc1p85ra…wsdrx6sh');
    expect(code.title).toBe(ADDRESS);
    expect(a.getAttribute('href')).toBe(`/address/${ADDRESS}`);
    expect(a.target).toBe('_blank');
  });
});
