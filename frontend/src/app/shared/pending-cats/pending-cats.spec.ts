/**
 * @test-kind unit
 * Real:   PendingCats with its template, WaitingMintsService, the SDK's wallet history (store, check, resend, sentences)
 *         over mints signed with a test key
 * Faked:  the node (HistoryNodePorts) -> an object the test sets; Cat21Service.pendingMints$ -> a Subject the test drives;
 *         cat21-ord's /inscription -> HttpTestingController; the browser's list -> an array in memory
 * Proves: one list of the wallet's mints on their way, from this browser and from the mempool, each with the state the node
 *         gives, what can be done about it, and no row once the cat has its place; sending again sends the kept bytes
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils';
import {
  Cat21Service, CatMintHistoryEntry, CoinSpender, HistoryNodePorts, pageQueue, PENDING_MINTS_INCOMPLETE_SENTENCE, PendingMint,
  PendingMintsReading, WalletHistoryEntry,
} from 'ordpool-sdk';
import { firstValueFrom, Observable, Subject } from 'rxjs';

import { environment } from '../../../environments/environment';
import { shortId } from '../../testing/short-id';
import { ASK_NODE_MS, historyNode, historyTransport, WaitingMintsService } from '../waiting-mints.service';
import { walletHistory } from '../wallet-history';
import { PendingCats } from './pending-cats';

const KEY = new Uint8Array(32).fill(7);
const PAY = btc.p2wpkh(pubECDSA(KEY));
const WALLET = { ordinalsAddress: 'bc1p85ra9kv6a48yvk4mq4hx08wxk6t32tdjw9ylahergexkymsc3uwsdrx6sh', paymentAddress: PAY.address! };

/** A signed mint of this wallet over the coin `<coin>:0`. */
function sentMint(coin: string, over: Partial<CatMintHistoryEntry> = {}): CatMintHistoryEntry {
  const tx = new btc.Transaction({ lockTime: 21 });
  tx.addInput({ txid: coin.repeat(32), index: 0, sequence: 0xfffffffe, witnessUtxo: { script: PAY.script, amount: 1_000n } });
  tx.addOutputAddress(WALLET.ordinalsAddress, 546n);
  tx.sign(KEY);
  tx.finalize();
  return { v: 2, kind: 'cat-mint', createdAt: Date.now(), recipients: [WALLET.ordinalsAddress], payer: WALLET.paymentAddress, tx: { txid: tx.id, hex: tx.hex }, status: 'pending', ...over };
}
const seen = (txid: string): PendingMint => ({ txid, vsize: 153, fee: 22, feeRate: 0.14, recipientAddress: WALLET.ordinalsAddress, seenAt: new Date().toISOString() });
const MINT = seen('6f'.repeat(32));

describe('app-pending-cats', () => {
  let feed: Subject<PendingMintsReading>;
  let asked: string[][];
  let stored: WalletHistoryEntry[];
  let blocked: boolean;
  let node: { status: Record<string, 'missing' | 'mempool' | 'confirmed' | 'down'>; spender: CoinSpender; sent: string[]; takes: boolean; refusal: string | null };
  let fixture: ComponentFixture<PendingCats>;

  beforeEach(() => {
    jest.useFakeTimers();
    feed = new Subject();
    asked = [];
    stored = [];
    blocked = false;
    node = { status: {}, spender: { by: null }, sent: [], takes: true, refusal: null };
    const ports: HistoryNodePorts = {
      txStatus: async (txid) => {
        const status = node.status[txid] ?? 'missing';
        if (status === 'down') throw new Error('HTTP 503');
        return status;
      },
      spenderOf: async () => node.spender,
      txHex: async () => { throw new Error('not asked for a mint'); },
      tipHeight: async () => 900_000,
      blockHeightOf: async (txid) => (node.status[txid] === 'confirmed' ? 899_000 : null),
      refusalOf: async () => node.refusal,
      sendTransaction: async (signed) => {
        node.sent.push(signed);
        const { id } = btc.Transaction.fromRaw(hex.decode(signed));
        if (!node.takes) throw new Error('sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met, 14 < 100"}');
        node.status[id] = 'mempool';
        return id;
      },
    };
    const cat21 = { pendingMints$: (addresses: string[]): Observable<PendingMintsReading> => { asked.push(addresses); return feed; } };
    const storage = { load: () => { if (blocked) throw new DOMException('denied', 'SecurityError'); return stored; }, save: (value: unknown) => { stored = value as WalletHistoryEntry[]; }, exclusive: pageQueue() };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting(), provideRouter([]),
        { provide: Cat21Service, useValue: cat21 },
        // A pair of transactions belongs to an inscribe; a mint goes out through the node port.
        { provide: historyTransport, useValue: {} },
        { provide: walletHistory, useValue: { storage, earlier: null } },
        { provide: historyNode, useValue: ports },
      ],
    });
    fixture = TestBed.createComponent(PendingCats);
  });
  afterEach(() => { fixture.destroy(); jest.useRealTimers(); });

  const q = (testid: string): HTMLElement[] => [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`)];
  const settle = async (): Promise<void> => { await jest.advanceTimersByTimeAsync(20); fixture.detectChanges(); };
  const askAgain = async (): Promise<void> => { await jest.advanceTimersByTimeAsync(ASK_NODE_MS); fixture.detectChanges(); };
  async function read(reading: PendingMintsReading): Promise<void> {
    feed.next(reading);
    await settle();
  }
  async function open(inputs: Record<string, unknown> = {}): Promise<void> {
    for (const [name, value] of Object.entries({ wallet: WALLET, ...inputs })) fixture.componentRef.setInput(name, value);
    await settle();
    await read({ mints: [], complete: true });
  }
  const states = (): (string | undefined)[] => q('pending-cats-state').map((e) => e.textContent?.trim());

  it('nothing waits: the block stays away', async () => {
    await open();
    expect(asked).toEqual([[WALLET.ordinalsAddress, WALLET.paymentAddress]]);
    await read({ mints: [MINT], complete: true });
    expect(q('pending-cats')).toHaveLength(1);
    await read({ mints: [], complete: true });
    expect(q('pending-cats')).toHaveLength(0);
  });

  it('an address could not be read and nothing is known: the block says so instead of staying away', async () => {
    await open();
    await read({ mints: [], complete: false });
    expect(q('pending-cats-incomplete').map((p) => p.textContent)).toEqual([PENDING_MINTS_INCOMPLETE_SENTENCE]);
    expect(q('pending-cats-item')).toHaveLength(0);

    await read({ mints: [], complete: true });
    expect(q('pending-cats')).toHaveLength(0);
  });

  it('mints of the last reading stay, with the sentence once above them, until a complete reading', async () => {
    await open();
    const other = seen('7a'.repeat(32));
    await read({ mints: [MINT, other], complete: false });
    expect(q('pending-cats-incomplete')).toHaveLength(1);
    expect(q('pending-cats-item')).toHaveLength(2);
    expect(q('pending-cats-incomplete')[0].compareDocumentPosition(q('pending-cats-item')[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await read({ mints: [MINT, other], complete: true });
    expect(q('pending-cats-incomplete')).toHaveLength(0);
    expect(q('pending-cats-item')).toHaveLength(2);
  });

  it('a mint sent elsewhere: the sleeping cat, the id in full behind its short form, when it was seen, and nothing to press', async () => {
    await open();
    await read({ mints: [MINT], complete: true });
    const [row] = q('pending-cats-item');
    const link = row.querySelector('a')!;
    expect(link.getAttribute('href')).toBe(`https://ordpool.space/tx/${MINT.txid}`);
    expect(link.textContent?.trim()).toBe(shortId(MINT.txid));
    expect(link.title).toBe(MINT.txid);
    expect(row.querySelector('img')?.alt).toBe('Sleeping cat, the mint is not confirmed yet');
    expect(row.textContent).toMatch(/seen\s+today\u00a0\d\d:\d\d/);
    expect(states()).toEqual(['Waiting for a block']);
    expect(row.querySelector('button')).toBeNull();
  });

  it('a mint sent from this browser and seen in the mempool is one row', async () => {
    const mint = sentMint('a1');
    stored = [mint];
    node.status[mint.tx.txid] = 'mempool';
    await open();
    await read({ mints: [seen(mint.tx.txid), MINT], complete: true });
    expect(q('pending-cats-item').map((e) => e.dataset['txid']).sort()).toEqual([mint.tx.txid, MINT.txid].sort());
    expect(q('pending-cats-item').find((e) => e.dataset['txid'] === mint.tx.txid)?.textContent).toMatch(/sent\s+today/);
  });

  it.each([
    ['Bitcoin Core would take it', null, { by: null }, 'missing'],
    ['Bitcoin Core has it already, the index does not show it', 'txn-already-known', { by: null }, 'unavailable'],
    ['Bitcoin Core has it in the mempool, the index does not show it', 'txn-already-in-mempool', { by: null }, 'unavailable'],
    ['its coin is gone, the index does not say to whom', 'missing-inputs', { by: null }, 'unavailable'],
    ['another unconfirmed transaction spends its coin', null, { by: 'ee'.repeat(32), height: null }, 'replaced-unconfirmed'],
  ])('a kept mint the index does not know, %s', async (_, refusal, spender, finding) => {
    const mint = sentMint('a1');
    stored = [mint];
    node.refusal = refusal;
    node.spender = spender as CoinSpender;
    const word = firstValueFrom(TestBed.inject(WaitingMintsService).check(mint.tx.txid));
    expect((await word)?.finding).toBe(finding);
    expect(await firstValueFrom(TestBed.inject(WaitingMintsService).check('77'.repeat(32)))).toBeNull();
  });

  it('the mempool has a mint the node did not find a moment earlier: it waits, and is not offered to be sent again', async () => {
    const mint = sentMint('a1');
    stored = [mint];
    await open();
    expect(states()).toEqual(['Not found']);
    await read({ mints: [seen(mint.tx.txid)], complete: true });
    expect(states()).toEqual(['Waiting for a block']);
    expect(q('pending-cats-resend')).toHaveLength(0);
  });

  it('the browser refuses its storage: the last rows stay, and the list says it is not complete', async () => {
    const mint = sentMint('a1');
    stored = [mint];
    node.status[mint.tx.txid] = 'mempool';
    await open();
    blocked = true;
    await askAgain();
    expect(q('pending-cats-incomplete')).toHaveLength(1);
    expect(states()).toEqual(['Waiting for a block']);
    blocked = false;
    await askAgain();
    expect(q('pending-cats-incomplete')).toHaveLength(0);
  });

  it('a mint of another wallet in this browser is not shown', async () => {
    const mint = sentMint('a1', { recipients: ['bc1qother'], payer: 'bc1qother' });
    stored = [mint];
    node.status[mint.tx.txid] = 'mempool';
    await open();
    expect(q('pending-cats')).toHaveLength(0);
  });

  it.each([
    ['the node is down', 'down', { by: null }, 'Not checked', 'We could not check this transaction just now. We will ask again.', null],
    ['the node does not know it', 'missing', { by: null }, 'Not found', 'Our node does not know this transaction any more. It may have been dropped or replaced. You can send the same signed transaction again. Your wallet is not asked, and the fee stays the same.', 'pending-cats-resend'],
    ['another unconfirmed transaction spends the coin', 'missing', { by: 'ee'.repeat(32), height: null }, 'Coin used twice', 'Another transaction spends the same coin. We are waiting to see which one is confirmed.', null],
    ['another confirmed transaction spent the coin', 'missing', { by: 'ee'.repeat(32), height: 899_000 }, 'Cannot be confirmed', 'The coin that paid for this mint was spent in another transaction, so this one cannot be confirmed any more.', 'pending-cats-remove'],
  ] as const)('%s', async (_, status, spender, title, sentence, button) => {
    const mint = sentMint('a1');
    stored = [mint];
    node.status[mint.tx.txid] = status;
    node.spender = spender;
    await open();
    expect(states()).toEqual([title]);
    expect(q('pending-cats-sentence').map((e) => e.textContent)).toEqual([sentence]);
    expect([...q('pending-cats-item')[0].querySelectorAll('button')].map((b) => b.dataset['testid']).filter((t) => t !== 'pending-cats-copy')).toEqual(button ? [button] : []);
    // A page about a transaction nobody knows would be empty: its id is text there.
    expect(q('pending-cats-item')[0].querySelector('a') === null).toBe(title !== 'Not checked');
    expect(node.sent).toEqual([]);
  });

  it('"Send again" sends the kept bytes once and the row waits again; nothing was sent before the click', async () => {
    const mint = sentMint('a1');
    stored = [mint];
    await open();
    await askAgain();
    expect(node.sent).toEqual([]);
    const button = q('pending-cats-resend')[0] as HTMLButtonElement;
    button.click();
    button.click();
    await settle();
    expect(node.sent).toEqual([mint.tx.hex]);
    expect(states()).toEqual(['Waiting for a block']);
  });

  it('a refused "Send again" says why, and the button stays', async () => {
    stored = [sentMint('a1')];
    node.takes = false;
    await open();
    q('pending-cats-resend')[0].click();
    await settle();
    expect(q('pending-cats-problem')).toHaveLength(1);
    expect(q('pending-cats-problem')[0].textContent?.trim()).not.toBe('');
    expect(states()).toEqual(['Not found']);
    expect((q('pending-cats-resend')[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it('the refusal stays while the row says the same, goes with the state, and does not come back with it', async () => {
    const mint = sentMint('a1');
    stored = [mint];
    node.takes = false;
    await open();
    q('pending-cats-resend')[0].click();
    await settle();
    await askAgain();
    expect(states()).toEqual(['Not found']);
    expect(q('pending-cats-problem')).toHaveLength(1);

    node.status[mint.tx.txid] = 'mempool';
    await askAgain();
    expect(states()).toEqual(['Waiting for a block']);
    expect(q('pending-cats-problem')).toHaveLength(0);

    node.status[mint.tx.txid] = 'missing';
    await askAgain();
    expect(states()).toEqual(['Not found']);
    expect(q('pending-cats-problem')).toHaveLength(0);
  });

  it('"Remove from this list" takes the row and the stored mint away', async () => {
    const [gone, stays] = [sentMint('a1'), sentMint('b2')];
    stored = [gone, stays];
    node.status[stays.tx.txid] = 'mempool';
    node.spender = { by: 'ee'.repeat(32), height: 899_000 };
    await open();
    q('pending-cats-remove')[0].click();
    await settle();
    expect(q('pending-cats-item').map((e) => e.dataset['txid'])).toEqual([stays.tx.txid]);
    expect(stored.map((e) => (e as CatMintHistoryEntry).tx.txid)).toEqual([stays.tx.txid]);
  });

  describe('confirmed', () => {
    const outputIs = (txid: string, answer: { indexed: boolean }): void =>
      TestBed.inject(HttpTestingController).expectOne(`${environment.ordExplorer}/output/${txid}:0`).flush({ outpoint: `${txid}:0`, address: null, script_pubkey: '', cats: [], sat_ranges: null, ...answer });
    const answer = (txid: string, address: string | null): void => {
      outputIs(txid, { indexed: true });
      TestBed.inject(HttpTestingController).expectOne(`${environment.ordExplorer}/inscription/${txid}i0`).flush({ id: `${txid}i0`, number: 9, address, satpoint: `${txid}:0:0`, sat: 1 });
    };
    async function confirm(inputs: Record<string, unknown>): Promise<string> {
      const mint = sentMint('a1');
      stored = [mint];
      node.status[mint.tx.txid] = 'mempool';
      await open(inputs);
      node.status[mint.tx.txid] = 'confirmed';
      await askAgain();
      return mint.tx.txid;
    }

    it('stays until the list below has the cat, and never stands beside it', async () => {
      const txid = await confirm({ listed: [] });
      answer(txid, WALLET.ordinalsAddress);
      await settle();
      expect(states()).toEqual(['Confirmed']);
      expect(q('pending-cats-item')[0].textContent).toContain('Your cat joins the list below in a moment.');
      fixture.componentRef.setInput('listed', [`${txid}i0`]);
      await settle();
      expect(q('pending-cats')).toHaveLength(0);
    });

    it('goes when the cat went on to somebody else', async () => {
      const txid = await confirm({ listed: [] });
      answer(txid, 'bc1qother');
      await settle();
      expect(q('pending-cats')).toHaveLength(0);
    });

    it('a block cat21-ord has not read yet: asked again, and the menu lets go once it has', async () => {
      const txid = await confirm({ compact: true });
      outputIs(txid, { indexed: false });
      TestBed.inject(HttpTestingController).expectNone(`${environment.ordExplorer}/inscription/${txid}i0`);
      await settle();
      expect(states()).toEqual(['Confirmed']);
      await askAgain();
      answer(txid, WALLET.ordinalsAddress);
      await settle();
      expect(q('pending-cats')).toHaveLength(0);
    });

    it('a mint that was confirmed before the page was opened has no row', async () => {
      const mint = sentMint('a1', { status: 'confirmed' });
      stored = [mint];
      node.status[mint.tx.txid] = 'confirmed';
      await open({ listed: [] });
      expect(q('pending-cats')).toHaveLength(0);
    });
  });

  it('the wallet menu: no sentence and no button, a row that needs a decision leads to "My cats"', async () => {
    stored = [sentMint('a1')];
    await open({ compact: true });
    expect(states()).toEqual(['Not found']);
    expect(q('pending-cats-sentence')).toHaveLength(0);
    expect(q('pending-cats-resend')).toHaveLength(0);
    expect(q('pending-cats-open').map((a) => a.getAttribute('href'))).toEqual(['/dashboard/cats']);
  });

  it('the list and the one in the wallet menu are named by their own heading, so both can stand on one page', async () => {
    stored = [sentMint('a1')];
    const names: string[] = [];
    for (const compact of [false, true]) {
      await open({ compact });
      const name = q('pending-cats')[0].getAttribute('aria-labelledby')!;
      expect(q('pending-cats')[0].querySelector(`[id="${name}"]`)?.textContent).toBe('On their way');
      names.push(name);
    }
    expect(new Set(names).size).toBe(2);
  });

  it('kept bytes of another transaction are never offered to be sent: no row, told as unreadable, still stored', async () => {
    const [mint, other] = [sentMint('a1'), sentMint('b2')];
    const mixed = { ...mint, tx: { txid: mint.tx.txid, hex: other.tx.hex } };
    stored = [mixed];
    await open();
    expect(q('pending-cats-resend')).toHaveLength(0);
    expect(q('pending-cats-item')).toHaveLength(0);
    expect(q('pending-cats-unreadable').map((e) => e.textContent?.trim())).toEqual(['Some mints saved in this browser could not be read. They stay saved.']);
    expect(stored).toEqual([mixed]);
  });

  it('a stored value that is no entry is told and stays stored', async () => {
    const strange = { v: 9, something: 'else' };
    stored = [strange as unknown as WalletHistoryEntry];
    await open();
    expect(q('pending-cats-unreadable')).toHaveLength(1);
    expect(stored).toEqual([strange]);
  });

  it('a browser that does not copy shows the full id', async () => {
    const mint = sentMint('a1');
    stored = [mint];
    await open();
    expect(navigator.clipboard).toBeUndefined();
    q('pending-cats-copy')[0].click();
    await settle();
    expect(q('pending-cats-full-id').map((e) => e.textContent)).toEqual([mint.tx.txid]);
  });
});
