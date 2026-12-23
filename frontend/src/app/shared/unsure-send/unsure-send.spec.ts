/**
 * @test-kind unit
 * Real:   UnsureSend, UnsureSendNotice with its template, the SDK's error and sentences
 * Faked:  txStatus (the node's answer per question) and the clock
 * Proves: only a send without a clear answer opens the notice; the txid stands there in full; the node is asked again
 *         until a block has the transaction; "start over" is offered only once the node knows it
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BROADCAST_OUTCOME_UNKNOWN_LEAD, BroadcastNotSentError, BroadcastOutcomeUnknownError, TxChainStatus } from 'ordpool-sdk';
import { Observable, of, Subject } from 'rxjs';

import { txStatus } from '../tx-status';
import { ASK_AGAIN_MS, PROBABLY_NOT_SENT_MS, UnsureSend, UnsureSendNotice } from './unsure-send';

const TXID = '6f'.repeat(32);

describe('UnsureSend', () => {
  it('opens for a send without a clear answer, with the txid, and for nothing else', () => {
    const unsure = new UnsureSend();
    unsure.take(new BroadcastNotSentError(null));
    unsure.take(new Error('broadcast HTTP 400: dust'));
    expect(unsure.open()).toBeNull();
    unsure.take(new BroadcastOutcomeUnknownError('broadcast HTTP 502', { signedTx: { txid: TXID, hex: '00' } }));
    expect(unsure.open()).toEqual({ txid: TXID });
    unsure.clear();
    expect(unsure.open()).toBeNull();
  });

  it('opens without a txid when the error carries no transaction', () => {
    const unsure = new UnsureSend();
    unsure.take(new BroadcastOutcomeUnknownError('broadcast HTTP 502'));
    expect(unsure.open()).toEqual({ txid: null });
  });
});

describe('app-unsure-send', () => {
  let answers: Array<TxChainStatus | Error>;
  let asked: string[];
  let fixture: ComponentFixture<UnsureSendNotice>;
  let startedOver: number;

  beforeEach(() => {
    jest.useFakeTimers();
    asked = [];
    startedOver = 0;
    const node = async (txid: string): Promise<TxChainStatus> => {
      asked.push(txid);
      const next = answers.shift();
      if (next === undefined || next instanceof Error) throw next ?? new Error('no answer staged');
      return next;
    };
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), { provide: txStatus, useValue: node }] });
    fixture = TestBed.createComponent(UnsureSendNotice);
    fixture.componentInstance.startOver.subscribe(() => { startedOver++; });
  });
  afterEach(() => {
    fixture.destroy();
    jest.useRealTimers();
  });

  async function show(txid: string | null): Promise<void> {
    fixture.componentRef.setInput('txid', txid);
    fixture.detectChanges();
    await pass(0);
  }
  async function pass(ms: number): Promise<void> {
    await jest.advanceTimersByTimeAsync(ms);
    fixture.detectChanges();
  }
  const q = (testid: string) => (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  /** The lines a person reads, one per paragraph or button. */
  const words = () => [...(fixture.nativeElement as HTMLElement).querySelectorAll('p, button')].map((e) => e.textContent!.replace(/\s+/g, ' ').trim());

  it('the node does not know it, cannot be asked, has it, and a block has it: each is told, then nobody asks any more', async () => {
    answers = ['missing', new Error('offline'), 'mempool', 'confirmed'];
    await show(TXID);
    expect(words()).toEqual([BROADCAST_OUTCOME_UNKNOWN_LEAD, `The transaction: ${TXID}`, 'Our node does not know this transaction yet. We will ask again.']);
    expect(q('unsure-send-start-over')).toBeNull();

    await pass(ASK_AGAIN_MS);
    expect(q('unsure-send-answer')?.textContent?.trim()).toBe('We could not check this transaction just now. We will ask again.');
    expect(q('unsure-send-start-over')).toBeNull();

    await pass(ASK_AGAIN_MS);
    expect(words()).toEqual(['✓ Your transaction was sent. Waiting for a block.', TXID, 'Start over']);
    expect(q('unsure-send-link')?.getAttribute('href')).toBe(`https://ordpool.space/tx/${TXID}`);

    await pass(ASK_AGAIN_MS);
    expect(words()).toEqual(['✓ Your transaction was sent and is in a block.', TXID, 'Start over']);
    await pass(10 * ASK_AGAIN_MS);
    expect(asked).toEqual([TXID, TXID, TXID, TXID]);

    q('unsure-send-start-over')!.click();
    expect(startedOver).toBe(1);
  });

  const ROUNDS = PROBABLY_NOT_SENT_MS / ASK_AGAIN_MS;
  const NOT_SENT = 'Our node still does not know this transaction, so it was probably not sent. Check your wallet activity. '
    + 'If it is not there either, reload this page to start again.';
  const notSent = () => q('unsure-send-probably-not-sent')?.textContent?.trim() ?? null;

  it('two minutes of "not known" in a row: the way out is told as well, and goes once the node knows the transaction', async () => {
    answers = [...Array<TxChainStatus>(ROUNDS + 1).fill('missing'), 'mempool'];
    await show(TXID);
    for (let i = 1; i < ROUNDS; i++) await pass(ASK_AGAIN_MS);
    expect(notSent()).toBeNull();

    await pass(ASK_AGAIN_MS);
    expect(words()).toEqual([
      BROADCAST_OUTCOME_UNKNOWN_LEAD,
      `The transaction: ${TXID}`,
      'Our node does not know this transaction yet. We will ask again.',
      NOT_SENT,
    ]);

    await pass(ASK_AGAIN_MS);
    expect(words()).toEqual(['✓ Your transaction was sent. Waiting for a block.', TXID, 'Start over']);
  });

  describe('a page that keeps the transaction', () => {
    async function waitedTwoMinutes(sendAgain: (txid: string) => Observable<string | null>): Promise<void> {
      answers = [...Array<TxChainStatus>(ROUNDS + 1).fill('missing'), 'mempool'];
      fixture.componentRef.setInput('sendAgain', sendAgain);
      await show(TXID);
      expect(q('unsure-send-again')).toBeNull();
      for (let i = 0; i < ROUNDS; i++) await pass(ASK_AGAIN_MS);
    }

    it('offers to send the same one again instead of starting over, once per click', async () => {
      const result = new Subject<string | null>();
      const sent: string[] = [];
      await waitedTwoMinutes((txid) => { sent.push(txid); return result; });
      expect(notSent()).toBe('Our node still does not know this transaction, so it was probably not sent. '
        + 'You can send the same signed transaction again. Your wallet is not asked, and the fee stays the same.');
      expect(sent).toEqual([]);
      q('unsure-send-again')!.click();
      q('unsure-send-again')!.click();
      await pass(0);
      expect(sent).toEqual([TXID]);
      expect(q('unsure-send-again')?.textContent?.trim()).toBe('Sending…');
      result.next(null);
      result.complete();
      await pass(ASK_AGAIN_MS);
      expect(words()).toEqual(['✓ Your transaction was sent. Waiting for a block.', TXID, 'Start over']);
    });

    it('says why the node did not take it, and can be pressed again', async () => {
      await waitedTwoMinutes(() => of('The fee is too low.'));
      q('unsure-send-again')!.click();
      await pass(0);
      expect(q('unsure-send-refused')?.textContent).toBe('The fee is too low.');
      expect((q('unsure-send-again') as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('while the node cannot be asked the time stands still, and nothing is claimed', async () => {
    const offline = () => new Error('offline');
    // One round short of two minutes, then an outage longer than two minutes.
    answers = [...Array<TxChainStatus>(ROUNDS).fill('missing'), ...Array.from({ length: 2 * ROUNDS }, offline), 'missing', 'missing'];
    await show(TXID);
    for (let i = 1; i < ROUNDS; i++) await pass(ASK_AGAIN_MS);
    for (let i = 0; i < 2 * ROUNDS; i++) {
      await pass(ASK_AGAIN_MS);
      expect(q('unsure-send')?.dataset['answer']).toBe('unavailable');
      expect(notSent()).toBeNull();
    }
    await pass(ASK_AGAIN_MS);
    expect(q('unsure-send')?.dataset['answer']).toBe('missing');
    expect(notSent()).toBeNull();
    await pass(ASK_AGAIN_MS);
    expect(notSent()).toBe(NOT_SENT);
  });

  it('without a txid the sentence stands alone and the node is not asked', async () => {
    answers = [];
    await show(null);
    expect(words()).toEqual([BROADCAST_OUTCOME_UNKNOWN_LEAD]);
    expect(asked).toEqual([]);
  });
});
