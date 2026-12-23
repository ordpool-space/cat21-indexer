/**
 * @test-kind unit
 * Real:   Cat21AskService, Cat21BidsService, Cat21SessionService, OpenPublish
 * Faked:  WalletService.signMessage -> the refusals of the wallets that sign messages; HttpClient -> HttpTestingController
 * Proves: a declined sign-in reaches both dialogs as one sentence, posts nothing, and the wallet is asked again only by the next click;
 *         a bid whose wallet was switched before it is posted is told by the SDK's sentence for that, without asking the other wallet
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { BehaviorSubject, defer, firstValueFrom, throwError } from 'rxjs';
import { WalletLeftError, WalletService } from 'ordpool-sdk';

import { Cat21AskService } from './cat21-ask.service';
import { Cat21BidsService } from './cat21-bids.service';

const ORDINALS = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9';
const PAYMENT = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8zeqchgx';
const COIN = { catTxid: 'aa'.repeat(32), catVout: 0, cats: [1385] };

/** As the SDK hands them on: the wallet's message, and its code when it sent one. */
const REFUSALS: [string, Error][] = [
  ['with a code (Leather, Unisat)', Object.assign(new Error('User rejected request'), { code: 4001 })],
  ['without a code (Xverse)', Object.assign(new Error('User rejected request.'), { code: null })],
];
const POSTS: [string, () => Promise<unknown>][] = [
  ['an ask', () => firstValueFrom(TestBed.inject(Cat21AskService).publishAsk({ ...COIN, catNumber: 1385, askSats: 21_000 }))],
  ['a bid', () => firstValueFrom(TestBed.inject(Cat21BidsService).postBid({
    ...COIN, headlineCatNumber: 1385, bidSats: 21_000, buyerOrdinalsAddress: ORDINALS, buyerPaymentAddress: PAYMENT, sellerPaymentAddress: PAYMENT, psbtBase64: 'AA==',
  }))],
];

it('a bid of a wallet the visitor left meanwhile: the SDK\'s sentence, no question in the other wallet, no post', async () => {
  localStorage.clear();
  let asked = 0;
  const signMessage = () => defer(() => { asked++; return throwError(() => new Error('not expected')); });
  TestBed.configureTestingModule({
    providers: [provideHttpClient(), provideHttpClientTesting(), { provide: WalletService, useValue: { connectedWallet$: new BehaviorSubject({ ordinalsAddress: 'bc1p-another', paymentAddress: PAYMENT }), signMessage, network: 'mainnet' } }],
  });
  await expect(POSTS[1][1]()).rejects.toEqual({ code: 'wallet-left-unpublished', detail: new WalletLeftError('published').message });
  expect(asked).toBe(0);
  TestBed.inject(HttpTestingController).verify();
});

describe('a sign-in declined in the wallet', () => {
  for (const [what, post] of POSTS) {
    it.each(REFUSALS)(`${what}, refused %s: one sentence, no post, one question per click`, async (_wallet, refusal) => {
      localStorage.clear();
      // As the SDK's signers: every subscription is a question in the wallet.
      let asked = 0;
      const signMessage = () => defer(() => { asked++; return throwError(() => refusal); });
      const connectedWallet$ = new BehaviorSubject({ ordinalsAddress: ORDINALS, paymentAddress: PAYMENT });
      TestBed.configureTestingModule({
        providers: [provideHttpClient(), provideHttpClientTesting(), { provide: WalletService, useValue: { connectedWallet$, signMessage, network: 'mainnet' } }],
      });

      await expect(post()).rejects.toMatchObject({
        code: 'wallet-signature-failed',
        detail: 'The sign-in with your wallet did not work (User rejected request). Try again and it asks you once more.',
      });
      expect(asked).toBe(1);
      TestBed.inject(HttpTestingController).verify();
      expect(localStorage.length).toBe(0);

      await expect(post()).rejects.toMatchObject({ code: 'wallet-signature-failed' });
      expect(asked).toBe(2);
    });
  }
});
