import { TxFailureCode } from 'ordpool-sdk';

/**
 * Whether an action page may offer its button, as far as the SDK's state goes.
 *
 * After a declined signature the snapshot stays on `error` with
 * `wallet-declined`: nothing was sent and the form is still filled in, so the
 * next click may ask the wallet again. Every other failure keeps the button
 * off, because it says nothing about whether a second try is safe.
 */
export function awaitsClick(snap: { state: string; failureCode: TxFailureCode | null }): boolean {
  return snap.state === 'ready' || (snap.state === 'error' && snap.failureCode === 'wallet-declined');
}
