/**
 * @test-kind unit
 * Real:   PendingCats with its template, the SDK's sentence and formatters
 * Mocked: Cat21Service.pendingMints$ (PendingMintsReading, the SDK's type) as a Subject the test drives
 * Proves: a reading that missed an address is told, with an empty list and
 *         above the mints of the last reading, and only until the next complete
 *         one; a complete empty reading shows nothing
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from '@jest/globals';
import { Cat21Service, PENDING_MINTS_INCOMPLETE_SENTENCE, PendingMint, PendingMintsReading } from 'ordpool-sdk';
import { Observable, Subject } from 'rxjs';

import { shortId } from '../../testing/short-id';
import { PendingCats } from './pending-cats';

const ADDRESS = 'bc1p85ra9kv6a48yvk4mq4hx08wxk6t32tdjw9ylahergexkymsc3uwsdrx6sh';
const mint = (txid: string): PendingMint => ({ txid, vsize: 153, fee: 22, feeRate: 0.14, recipientAddress: ADDRESS, seenAt: new Date().toISOString() });
const MINT = mint('6f'.repeat(32));

describe('app-pending-cats', () => {
  let readings: Subject<PendingMintsReading>;
  let asked: string[][];
  let fixture: ComponentFixture<PendingCats>;

  beforeEach(() => {
    readings = new Subject();
    asked = [];
    const cat21 = { pendingMints$: (addresses: string[]): Observable<PendingMintsReading> => { asked.push(addresses); return readings; } };
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), { provide: Cat21Service, useValue: cat21 }] });
    fixture = TestBed.createComponent(PendingCats);
  });

  const q = (testid: string): HTMLElement[] => [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`)];
  async function read(reading: PendingMintsReading): Promise<void> {
    readings.next(reading);
    await fixture.whenStable();
  }
  async function connect(): Promise<void> {
    fixture.componentRef.setInput('addresses', [ADDRESS]);
    await fixture.whenStable();
    expect(asked).toEqual([[ADDRESS]]);
  }

  it('nothing waits: the block stays away', async () => {
    await connect();
    await read({ mints: [MINT], complete: true });
    expect(q('pending-cats')).toHaveLength(1);
    await read({ mints: [], complete: true });
    expect(q('pending-cats')).toHaveLength(0);
  });

  it('an address could not be read and nothing is known: the block says so instead of staying away', async () => {
    await connect();
    await read({ mints: [], complete: false });
    expect(q('pending-cats-incomplete').map((p) => p.textContent)).toEqual([PENDING_MINTS_INCOMPLETE_SENTENCE]);
    expect(q('pending-cats-item')).toHaveLength(0);

    await read({ mints: [], complete: true });
    expect(q('pending-cats')).toHaveLength(0);
  });

  it('mints of the last reading stay, with the sentence once above them, until a complete reading', async () => {
    await connect();
    const other = mint('7a'.repeat(32));
    await read({ mints: [MINT, other], complete: false });
    expect(q('pending-cats-incomplete')).toHaveLength(1);
    expect(q('pending-cats-item')).toHaveLength(2);
    expect(q('pending-cats-incomplete')[0].compareDocumentPosition(q('pending-cats-item')[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await read({ mints: [MINT, other], complete: true });
    expect(q('pending-cats-incomplete')).toHaveLength(0);
    expect(q('pending-cats-item')).toHaveLength(2);
  });

  it('a row: the id in full behind its short form, the rate with two decimals, the time of today', async () => {
    await connect();
    await read({ mints: [MINT], complete: true });
    const [row] = q('pending-cats-item');
    const link = row.querySelector('a');
    expect(link?.getAttribute('href')).toBe(`https://ordpool.space/tx/${MINT.txid}`);
    expect(link?.textContent?.trim()).toBe(shortId(MINT.txid));
    expect(link?.querySelector('code')?.title).toBe(MINT.txid);
    expect(row.querySelector('.pending-fee')?.textContent).toBe('0.14\u00a0sat/vB');
    expect(row.querySelector('.pending-seen')?.textContent).toMatch(/^since today\u00a0\d\d:\d\d$/);
  });
});
