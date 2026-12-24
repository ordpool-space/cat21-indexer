/**
 * @test-kind unit
 * Real:   OpenPublish, WalletAsk, the SDK's OpenSignature and its sentences
 * Faked:  WalletService -> WalletServiceStub; the wallet's answer and the backend's -> Subjects
 * Proves: nothing is posted for a wallet that left before it signed, the notice follows the wallet, giving up ends the
 *         request at once, and a post on its way is reported whatever the wallet does
 */
import { describe, expect, it, jest } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { REQUEST_LEFT_OPEN, WALLET_LEFT_UNPUBLISHED, WALLET_NOT_CONNECTED, WalletInfo, WalletNotConnectedError, WalletService } from 'ordpool-sdk';
import { Subject } from 'rxjs';

import { makeWallet, WalletServiceStub } from '../../testing/wallet.fixtures';
import { OpenPublish } from './open-publish';
import { WalletAsk } from './wallet-ask';

/** Lets everything already settled go through. */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve));

const LEFT = { code: 'wallet-left-unpublished', detail: WALLET_LEFT_UNPUBLISHED };
const OTHER_ACCOUNT = makeWallet({ ordinalsAddress: 'bc1p-other' });

async function asked() {
  const wallets = new WalletServiceStub();
  const wallet: WalletInfo = makeWallet();
  wallets.connectedWalletSubject.next(wallet);
  TestBed.configureTestingModule({ providers: [{ provide: WalletService, useValue: wallets }] });
  const publish = TestBed.inject(OpenPublish);
  const signed = new Subject<string>();
  const answer = new Subject<string>();
  const post = jest.fn((_: string) => answer);
  const outcome: { value?: string; error?: unknown } = {};
  const page = publish.run(wallet, signed, post).subscribe({ next: (value) => { outcome.value = value; }, error: (error: unknown) => { outcome.error = error; } });
  await turn();
  return { publish, wallets: wallets.connectedWalletSubject, wallet, signed, answer, post, outcome, page };
}

describe('OpenPublish', () => {
  it('posts what the wallet signed and passes the answer on', async () => {
    const t = await asked();
    expect(t.post).toHaveBeenCalledTimes(0);
    t.signed.next('signature');
    await turn();
    expect(t.post.mock.calls).toEqual([['signature']]);
    t.answer.next('row');
    await turn();
    expect(t.outcome).toEqual({ value: 'row' });
    expect(t.publish.requestLeftOpen()).toBeNull();
  });

  it.each([
    ['disconnected', null, REQUEST_LEFT_OPEN.disconnected],
    ['switched to another account', OTHER_ACCOUNT, REQUEST_LEFT_OPEN.switched],
  ])('a wallet %s: the notice stands until the answer, and the late signature posts nothing', async (_how, now, sentence) => {
    const t = await asked();
    t.wallets.next(now);
    expect(t.publish.requestLeftOpen()).toBe(sentence);
    t.signed.next('late');
    await turn();
    expect(t.post).toHaveBeenCalledTimes(0);
    expect(t.outcome).toEqual({ error: LEFT });
    expect(t.publish.requestLeftOpen()).toBeNull();
  });

  it('a wallet that does not know this site any more, forgotten before its error arrives: the sentence for that, and no post', async () => {
    const t = await asked();
    t.wallets.next(null);
    t.signed.error(new WalletNotConnectedError());
    await turn();
    expect(t.outcome).toEqual({ error: { code: 'wallet-not-connected', detail: WALLET_NOT_CONNECTED } });
    expect(t.post).toHaveBeenCalledTimes(0);
    expect(t.publish.requestLeftOpen()).toBeNull();
  });

  it('the same wallet back before it signed: the notice goes and the signature counts', async () => {
    const t = await asked();
    t.wallets.next(null);
    t.wallets.next(makeWallet());
    expect(t.publish.requestLeftOpen()).toBeNull();
    t.signed.next('signature');
    await turn();
    expect(t.post.mock.calls).toEqual([['signature']]);
  });

  it('giving up ends the request at once and stops listening for the signature', async () => {
    const t = await asked();
    expect(t.publish.abandon()).toBe(false);
    t.wallets.next(null);
    expect(t.publish.abandon()).toBe(true);
    await turn();
    expect(t.outcome).toEqual({ error: LEFT });
    expect(t.publish.requestLeftOpen()).toBeNull();
    expect(t.signed.observed).toBe(false);
    // Back in time for a late answer: it still posts nothing.
    t.wallets.next(t.wallet);
    t.signed.next('late');
    await turn();
    expect(t.post).toHaveBeenCalledTimes(0);
  });

  it('the old signature arrives while a new request is open: only the new one is posted', async () => {
    const t = await asked();
    t.wallets.next(null);
    t.publish.abandon();
    t.wallets.next(t.wallet);
    const second = new Subject<string>();
    t.publish.run(t.wallet, second, t.post).subscribe();
    await turn();
    t.signed.next('old');
    await turn();
    expect(t.post).toHaveBeenCalledTimes(0);
    second.next('new');
    await turn();
    expect(t.post.mock.calls).toEqual([['new']]);
  });

  it('a post on its way cannot be given up, and its answer is reported after the wallet left', async () => {
    const t = await asked();
    t.signed.next('signature');
    await turn();
    t.wallets.next(null);
    expect(t.publish.requestLeftOpen()).toBeNull();
    expect(t.publish.abandon()).toBe(false);
    t.answer.next('row');
    await turn();
    expect(t.outcome).toEqual({ value: 'row' });
  });

  it('the page is gone before the wallet signed: the signature is not read any more and posts nothing', async () => {
    const t = await asked();
    t.page.unsubscribe();
    expect(t.signed.observed).toBe(false);
    t.signed.next('late');
    await turn();
    expect(t.post).toHaveBeenCalledTimes(0);
  });

  it('the page is gone while the post is on its way: the post runs to its answer and counts as sending until then', async () => {
    const t = await asked();
    const walletAsk = TestBed.inject(WalletAsk);
    t.signed.next('signature');
    await turn();
    t.page.unsubscribe();
    expect(t.answer.observed).toBe(true);
    expect(walletAsk.sending()).toBe(true);
    t.answer.next('row');
    await turn();
    expect(t.answer.observed).toBe(false);
    expect(walletAsk.sending()).toBe(false);
  });
});
