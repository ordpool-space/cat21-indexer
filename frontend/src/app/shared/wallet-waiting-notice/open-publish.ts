import { inject, Injectable, signal } from '@angular/core';
import { OpenSignature, WalletLeftError, WalletService } from 'ordpool-sdk';
import { catchError, defer, finalize, firstValueFrom, from, Observable, Subject, takeUntil, throwError } from 'rxjs';

import { WalletAsk } from './wallet-ask';

/** The error of a post whose wallet was disconnected or switched before it signed; `detail` is the SDK's sentence. */
export interface WalletLeftFailure {
  code: 'wallet-left-unpublished';
  detail: string;
}

/**
 * Signing and posting an ask or a bid, as one step for the wallet that was
 * asked (the SDK's `OpenSignature`): when it is disconnected or switched
 * before it signed, nothing is posted, also when its signature still arrives.
 * One for the whole app, as `WalletAsk`: the page that asks is held until the
 * outcome, so no second page can ask.
 */
@Injectable({ providedIn: 'root' })
export class OpenPublish {
  private readonly walletService = inject(WalletService);
  private readonly walletAsk = inject(WalletAsk);
  private readonly signature = new OpenSignature(() => this.walletService.connectedWallet$.getValue(), 'published');

  /** The SDK's sentence while the asked wallet is gone and has not answered; null otherwise. */
  readonly requestLeftOpen = signal<string | null>(null);

  /** A request that was given up; its signature is not read any more, so none is kept either. */
  private readonly abandoned = new Subject<void>();

  constructor() {
    this.walletService.connectedWallet$.subscribe(() => this.followWallet());
  }

  /** `sign` asks the wallet; `post` runs with its answer, and only while `wallet` is still the connected one. */
  run<H, T>(wallet: Parameters<OpenSignature['run']>[0], sign: Observable<H>, post: (signed: H) => Observable<T>): Observable<T> {
    // Promises inside: `OpenSignature.run` takes an async function.
    return defer(() => from(this.signature.run(wallet, async (beforeSending) => {
      const signed = await firstValueFrom(sign.pipe(takeUntil(this.abandoned)));
      beforeSending();
      return firstValueFrom(this.walletAsk.whileSending(post(signed)));
    }))).pipe(
      catchError((err: unknown) => throwError(() => (err instanceof WalletLeftError
        ? { code: 'wallet-left-unpublished', detail: err.message } satisfies WalletLeftFailure
        : err))),
      finalize(() => this.followWallet()),
    );
  }

  /** Gives up a request whose wallet is gone; false when there is nothing to give up. */
  abandon(): boolean {
    const abandoned = this.signature.abandon();
    if (abandoned) this.abandoned.next();
    return abandoned;
  }

  private followWallet(): void {
    this.requestLeftOpen.set(this.signature.hold({}).requestLeftOpen);
  }
}
