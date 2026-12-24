import { TestBed } from '@angular/core/testing';
import { DroppedSelection } from 'ordpool-sdk';

import { DroppedSelectionNotice } from './dropped-selection-notice';

/**
 * Every drop reason the SDK reports renders the SDK's own line
 * (`droppedPickLine`), pinned here verbatim as approved: a reason without a
 * line would render an empty notice frame, and a page-side sentence would be a
 * second source of text.
 */
function render(dropped: DroppedSelection): string {
  const fixture = TestBed.createComponent(DroppedSelectionNotice);
  fixture.componentRef.setInput('dropped', dropped);
  fixture.detectChanges();
  return (fixture.nativeElement.textContent ?? '').replace(/\s+/g, ' ').trim();
}

const TXID = 'c'.repeat(64);

describe('DroppedSelectionNotice', () => {
  it('words `gone`', () => {
    expect(render({ txid: TXID, vout: 1, reason: 'gone' }))
      .toBe('The coin you picked is no longer in the wallet, so it was replaced.');
  });

  it('words `below-requirement`', () => {
    expect(render({ txid: TXID, vout: 0, reason: 'below-requirement' }))
      .toBe('The coin you picked no longer covers this action at this fee rate, so it was replaced.');
  });

  it('words `contents-changed`', () => {
    expect(render({ txid: TXID, vout: 2, reason: 'contents-changed' }))
      .toBe('What the coin you picked carries has changed since you picked it, so your pick was set aside. Pick it again to pay with it as it is now.');
  });

  it('words `scan-failed`', () => {
    expect(render({ txid: TXID, vout: 4, reason: 'scan-failed' }))
      .toBe('The coin you picked could not be checked just now, so your pick was set aside. Pick it again in a moment.');
  });

  it('words `not-scanned`', () => {
    expect(render({ txid: TXID, vout: 3, reason: 'not-scanned' }))
      .toBe('What the coin you picked holds has not been checked yet, so it was replaced.');
  });
});
