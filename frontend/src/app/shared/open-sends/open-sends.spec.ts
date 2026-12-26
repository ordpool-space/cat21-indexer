/**
 * @test-kind unit
 * Real:   OpenSendsNotice, OpenSendsService, the SDK's OpenSends
 * Faked:  the node OpenSends asks, and the clock
 * Proves: each send stands in the note with the SDK's sentence for its state; the one a form speaks about does not stand
 *         there too; a coin counts as spent until another transaction took its place or the person closed the entry
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ASK_FIRST_MS, NewOpenSend, OPEN_SEND_REPLACED, OPEN_SEND_SENT, OpenSends, OpenSendsNode, Network } from 'ordpool-sdk';

import { OpenSendsNotice } from './open-sends-notice';
import { openSends, OpenSendsService, SendNamedByForm } from './open-sends.service';

const COIN = { txid: 'c1'.repeat(32), vout: 1 };
const OTHER = { txid: 'c1'.repeat(32), vout: 2 };
const send = (txid: string | null, over: Partial<NewOpenSend> = {}): NewOpenSend => ({
  action: 'transfer', state: 'unclear', sentence: `about ${txid}`, network: Network.Mainnet, sendingAddress: null,
  coins: [`${COIN.txid}:${COIN.vout}`], txid, isTxidFixed: true, ...over,
});

describe('app-open-sends', () => {
  let sends: OpenSends;
  let status: 'missing' | 'mempool';
  let spender: Awaited<ReturnType<OpenSendsNode['spenderOf']>>;

  beforeEach(() => {
    jest.useFakeTimers();
    status = 'missing';
    spender = { by: null };
    const unasked = async (): Promise<never> => { throw new Error('not in this spec'); };
    const node: OpenSendsNode = { txStatus: async () => status, spenderOf: async () => spender, txHex: unasked, sendTransaction: unasked, blockHeightOf: unasked, tipHeight: unasked };
    sends = new OpenSends(() => node);
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), provideRouter([]), { provide: openSends, useValue: sends }] });
  });
  afterEach(() => { jest.useRealTimers(); });

  function show() {
    const fixture = TestBed.createComponent(OpenSendsNotice);
    return () => {
      fixture.detectChanges();
      return [...(fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="open-send-sentence"]')].map((e) => e.textContent);
    };
  }

  it('nothing sent: nothing is shown', () => {
    expect(show()()).toEqual([]);
  });

  it('every open send has its note, the newest first', () => {
    sends.add(send('a1'.repeat(32)));
    sends.add(send(null));
    expect(show()()).toEqual(['about null', `about ${'a1'.repeat(32)}`]);
  });

  it.each(['a1'.repeat(32), null])('the send a form speaks about (%s) stands there once the form is gone', (txid) => {
    const sentences = show();
    sends.add(send('b2'.repeat(32)));
    sends.add(send(txid));
    const form = TestBed.inject(SendNamedByForm).current;
    form.set({ txid });
    expect(sentences()).toEqual([`about ${'b2'.repeat(32)}`]);
    form.set(null);
    expect(sentences()).toEqual([`about ${txid}`, `about ${'b2'.repeat(32)}`]);
  });

  it('the node knows it: the note says that it was sent, and its coin still counts as spent', async () => {
    const sentences = show();
    sends.add(send('a1'.repeat(32)));
    status = 'mempool';
    await jest.advanceTimersByTimeAsync(ASK_FIRST_MS);
    expect(sentences()).toEqual([OPEN_SEND_SENT]);
    expect(TestBed.inject(OpenSendsService).spends(COIN)).toBe(true);
  });

  it('another transaction in a block took the coin: the note says so, and the cat may be sent again', async () => {
    const sentences = show();
    sends.add(send('a1'.repeat(32)));
    spender = { by: 'd4'.repeat(32), height: 900_000 };
    await jest.advanceTimersByTimeAsync(ASK_FIRST_MS);
    expect(sentences()).toEqual([OPEN_SEND_REPLACED]);
    expect(TestBed.inject(OpenSendsService).spends(COIN)).toBe(false);
  });

  it('a coin is spent by the send that names exactly it, until the person closes the entry', () => {
    const service = TestBed.inject(OpenSendsService);
    const id = sends.add(send('a1'.repeat(32)));
    expect([service.spends(COIN), service.spends(OTHER)]).toEqual([true, false]);
    service.close(id);
    expect(service.spends(COIN)).toBe(false);
  });
});
