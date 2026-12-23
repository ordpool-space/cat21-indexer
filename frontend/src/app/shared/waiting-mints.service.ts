import { HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable, InjectionToken } from '@angular/core';
import {
  Cat21Service,
  entryBelongsTo,
  esploraHistoryNode,
  esploraInscribeTransport,
  HistoryAction,
  HistoryFinding,
  historyEntryTxid,
  HistoryNodePorts,
  historySentence,
  InscribeBroadcastTransport,
  loadWalletHistory,
  parseCatId,
  PendingMint,
  PendingMintsReading,
  refreshWalletHistory,
  removeFromWalletHistory,
  resendFromWalletHistory,
  WalletHistoryEntry,
  WalletHistoryRefresh,
} from 'ordpool-sdk';
import { catchError, combineLatest, concat, defaultIfEmpty, defer, exhaustMap, filter, forkJoin, from, map, merge, Observable, of, scan, shareReplay, Subject, switchMap, tap, timer } from 'rxjs';

import { esploraApiBase } from './esplora-base';
import { OrdApiService } from './ord-api.service';
import { cat21Config } from './sdk-tokens';
import { KeptWord } from './unsure-send/unsure-send';
import { walletHistory } from './wallet-history';

/** How often the node is asked about the kept mints, the rhythm of the SDK's mempool feed. */
export const ASK_NODE_MS = 30_000;

export const historyNode = new InjectionToken<HistoryNodePorts>('historyNode', {
  providedIn: 'root',
  factory: () => esploraHistoryNode([esploraApiBase(inject(cat21Config))]),
});

export const historyTransport = new InjectionToken<InscribeBroadcastTransport>('historyTransport', {
  providedIn: 'root',
  factory: () => esploraInscribeTransport([esploraApiBase(inject(cat21Config))], { history: inject(walletHistory) }),
});

export interface WalletAddresses {
  ordinalsAddress: string;
  paymentAddress: string;
}

export type WaitingState = Extract<HistoryFinding, 'waiting' | 'unavailable' | 'missing' | 'replaced-unconfirmed' | 'replaced-confirmed' | 'confirmed'>;

/** A mint of the wallet that is not among its cats yet. */
export interface WaitingMint {
  txid: string;
  /** When this browser sent it, or, for a mint sent elsewhere, when it was first seen here. */
  at: number;
  /** This browser sent it and keeps its signed transaction. */
  kept: boolean;
  state: WaitingState;
  /** The SDK's sentence for the state, and what the person can do. */
  sentence: string;
  action: HistoryAction | null;
  /** Once cat21-ord knows the cat of a confirmed mint: who holds it. Undefined before. */
  holder?: string | null;
}

export interface WaitingMints {
  /** Newest first. */
  mints: WaitingMint[];
  /** False when an address or this browser's list could not be read: an empty list then does not say that nothing waits. */
  complete: boolean;
  /** Stored values of this browser's list that are no entries; they stay stored. */
  unreadable: number;
}

interface Kept {
  entries: WalletHistoryEntry[];
  findings: Record<string, HistoryFinding>;
  unreadable: number;
  complete: boolean;
}

const NOT_READ: Kept = { entries: [], findings: {}, unreadable: 0, complete: false };

/**
 * The connected wallet's mints that are not among its cats yet, as one list:
 * those this browser sent (the SDK's wallet history, with the node's word on
 * each) and those its addresses have in the mempool from anywhere else.
 */
@Injectable({ providedIn: 'root' })
export class WaitingMintsService {
  private readonly cat21 = inject(Cat21Service);
  private readonly ord = inject(OrdApiService);
  private readonly stores = inject(walletHistory);
  private readonly node = inject(historyNode);
  private readonly transport = inject(historyTransport);

  /** What a resend or a removal left behind, for every open list. */
  private readonly changed = new Subject<Kept>();
  /** Mints seen without a block since the page was loaded. Only these are told once they are confirmed. */
  private readonly seenWaiting = new Set<string>();
  /** Holder of each confirmed mint's cat, once cat21-ord knows it. */
  private readonly holders = new Map<string, string | null>();
  private shared: { key: string; list: Observable<WaitingMints> } | null = null;

  /** Asked for as long as someone listens. The wallet menu and the page share one list. */
  of(wallet: WalletAddresses): Observable<WaitingMints> {
    const key = `${wallet.ordinalsAddress} ${wallet.paymentAddress}`;
    if (this.shared?.key !== key) {
      const addresses = [...new Set([wallet.ordinalsAddress, wallet.paymentAddress])];
      const list = combineLatest([this.kept(), this.cat21.pendingMints$(addresses)]).pipe(
        map(([kept, feed]) => this.merged(wallet, kept, feed)),
        shareReplay({ bufferSize: 1, refCount: true }),
      );
      this.shared = { key, list };
    }
    return this.shared.list;
  }

  /** Sends the kept transaction again, byte for byte. Emits why it did not go out, or null once the node has it. */
  sendAgain(txid: string): Observable<string | null> {
    return defer(() => resendFromWalletHistory(this.stores, txid, this.node, this.transport)).pipe(
      tap((result) => this.changed.next(this.read(result))),
      map(({ failure }) => failure?.userMessage ?? null),
    );
  }

  /** The SDK's check of one kept mint: who spent its coins, and whether Bitcoin Core would take it. Null when it is not kept. */
  check(txid: string): Observable<KeptWord | null> {
    return defer(() => refreshWalletHistory(this.stores, this.node)).pipe(
      map(({ entries, checked }) => {
        const entry = entries.find((e) => historyEntryTxid(e) === txid);
        const finding = checked[txid]?.finding;
        return entry && finding ? { finding, sentence: historySentence(entry, finding).sentence } : null;
      }),
    );
  }

  /** Takes the mint off this browser's list. Emits null once it is gone. */
  remove(txid: string): Observable<null> {
    return defer(() => removeFromWalletHistory(this.stores, txid)).pipe(
      switchMap(() => refreshWalletHistory(this.stores, this.node)),
      tap((left) => this.changed.next(this.read(left))),
      map(() => null),
    );
  }

  /** The stored list at once, then with the node's word on it. A list that cannot be read keeps the last one and says so. */
  private kept(): Observable<Kept> {
    const stored = defer(() => loadWalletHistory(this.stores)).pipe(map((loaded) => this.read({ ...loaded, checked: {} })));
    const asked = timer(0, ASK_NODE_MS).pipe(
      exhaustMap(() => defer(() => refreshWalletHistory(this.stores, this.node)).pipe(
        map((refreshed) => this.read(refreshed)),
        switchMap((kept) => this.withHolders(kept)),
        catchError(() => of(NOT_READ)),
      )),
    );
    return merge(concat(stored.pipe(catchError(() => of(NOT_READ))), asked), this.changed).pipe(
      scan((before, now) => (now === NOT_READ ? { ...before, complete: false } : now)),
    );
  }

  private read({ entries, checked, unreadable }: Pick<WalletHistoryRefresh, 'entries' | 'checked' | 'unreadable'>): Kept {
    const mints = entries.filter((e) => e.kind === 'cat-mint');
    for (const mint of mints) if (mint.status !== 'confirmed' && mint.status !== 'not-sent') this.seenWaiting.add(mint.tx.txid);
    return {
      entries: mints,
      findings: Object.fromEntries(Object.entries(checked).map(([txid, { finding }]) => [txid, finding])),
      unreadable: unreadable.length,
      complete: true,
    };
  }

  /** Asks cat21-ord for the cats of mints that got their block while the page was open, until it knows them. */
  private withHolders(kept: Kept): Observable<Kept> {
    const open = kept.entries.map(historyEntryTxid).filter((txid, i) => kept.entries[i].status === 'confirmed' && this.seenWaiting.has(txid) && !this.holders.has(txid));
    if (open.length === 0) return of(kept);
    // The output first: ord knows every output of the chain and says whether it has read the block. The cat itself is
    // a 404 until then, which is an ordinary wait and no failed request.
    return forkJoin(open.map((txid) => this.ord.getOutput(`${txid}:0`).pipe(
      filter(({ indexed }) => indexed),
      switchMap(() => this.ord.getCat(parseCatId(txid))),
      tap(({ address }) => this.holders.set(txid, address)),
      defaultIfEmpty(null),
      // Says nothing about the cat, and is asked again.
      catchError((err: unknown) => {
        if (!(err instanceof HttpErrorResponse)) throw err;
        return of(null);
      }),
    ))).pipe(map(() => kept));
  }

  private merged(wallet: WalletAddresses, kept: Kept, feed: PendingMintsReading): WaitingMints {
    const inMempool = new Set(feed.mints.map((m) => m.txid));
    const own = kept.entries.filter((entry) => entryBelongsTo(entry, wallet)).flatMap((entry) => this.ownMint(entry, kept, inMempool));
    const known = new Set(kept.entries.map(historyEntryTxid));
    const others = feed.mints.filter((m) => !known.has(m.txid)).map(otherMint);
    return {
      mints: [...own, ...others].sort((a, b) => b.at - a.at),
      complete: kept.complete && feed.complete,
      unreadable: kept.unreadable,
    };
  }

  /** No row for a mint the network refused (the mint page said so) and for one confirmed before the page was loaded. */
  private ownMint(entry: WalletHistoryEntry, kept: Kept, inMempool: ReadonlySet<string>): WaitingMint[] {
    const txid = historyEntryTxid(entry);
    const base = { txid, at: entry.createdAt, kept: true };
    if (entry.status === 'confirmed') {
      return this.seenWaiting.has(txid)
        ? [{ ...base, state: 'confirmed', ...historySentence(entry, 'confirmed'), ...(this.holders.has(txid) ? { holder: this.holders.get(txid) } : {}) }]
        : [];
    }
    // The mempool feed names it: whatever was found a moment earlier, it waits.
    const finding = inMempool.has(txid) ? 'waiting' : kept.findings[txid];
    const state = finding ?? (entry.status === 'missing' ? 'missing' : entry.status === 'not-sent' ? 'not-sent' : 'waiting');
    return isWaitingState(state) ? [{ ...base, state, ...historySentence(entry, finding) }] : [];
  }
}

function otherMint(mint: PendingMint): WaitingMint {
  return {
    txid: mint.txid,
    at: new Date(mint.seenAt).getTime(),
    kept: false,
    state: 'waiting',
    ...historySentence({ kind: 'cat-mint', status: 'pending' }, 'waiting'),
  };
}

const STATES: readonly HistoryFinding[] = ['waiting', 'unavailable', 'missing', 'replaced-unconfirmed', 'replaced-confirmed', 'confirmed'] satisfies WaitingState[];
const isWaitingState = (finding: HistoryFinding): finding is WaitingState => STATES.includes(finding);
