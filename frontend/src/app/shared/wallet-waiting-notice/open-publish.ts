import { inject, Injectable, signal } from '@angular/core';
import { OpenSignature, WalletLeftError, WalletNotConnectedError, WalletService } from 'ordpool-sdk';
import { catchError, finalize, Observable, switchMap, take, throwError } from 'rxjs';

import { signInFailure } from '../cat21-session.service';
import { WalletAsk } from './wallet-ask';

/** The error of a post whose wallet was gone before it signed; `detail` is the SDK's sentence. */
export interface WalletGoneFailure {
  /** Disconnected or switched by the visitor, or this site is not connected in the wallet any more. */
  code: 'wallet-left-unpublished' | 'wallet-not-connected';
  detail: string;
}

/** `err` of a request as a page shows it; null when the wallet is not gone. */
function walletGone(err: unknown): WalletGoneFailure | null {
  if (err instanceof WalletLeftError) return { code: 'wallet-left-unpublished', detail: err.message };
  if (err instanceof WalletNotConnectedError) return { code: 'wallet-not-connected', detail: err.message };
  return null;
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

  constructor() {
    this.walletService.connectedWallet$.subscribe(() => this.followWallet());
  }

  /**
   * `sign` asks the wallet; `post` runs with its answer, and only while `wallet`
   * is still the connected one. An error of `sign` is worded only here, because
   * the SDK recognises the refusal of a wallet that left by the wallet's own error.
   */
  run<H, T>(wallet: Parameters<OpenSignature['run$']>[0], sign: Observable<H>, post: (signed: H) => Observable<T>): Observable<T> {
    let posting = false;
    return this.signature.run$(wallet, (beforeSending) => sign.pipe(
      take(1),
      switchMap((signed) => {
        beforeSending();
        posting = true;
        return this.walletAsk.whileSending(post(signed));
      }),
    )).pipe(
      catchError((err: unknown) => throwError(() => walletGone(err) ?? (posting ? err : signInFailure(err)))),
      finalize(() => this.followWallet()),
    );
  }

  /** Gives up a request whose wallet is gone; false when there is nothing to give up. */
  abandon(): boolean {
    return this.signature.abandon();
  }

  private followWallet(): void {
    this.requestLeftOpen.set(this.signature.hold({}).requestLeftOpen);
  }
}
