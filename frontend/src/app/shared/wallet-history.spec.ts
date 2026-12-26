/**
 * @test-kind unit
 * Real:   walletHistory, txStatus, the SDK's storage and status reader, jsdom's localStorage
 * Faked:  fetch (the node's answer)
 * Proves: the list of signed mints has a key per network and is read back; our node is asked under the app's own API
 */
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from '@jest/globals';
import { Network } from 'ordpool-sdk';

import { bitcoinNetwork, cat21Config } from './sdk-tokens';
import { txStatus } from './tx-status';
import { walletHistory } from './wallet-history';

afterEach(() => localStorage.clear());

describe('walletHistory', () => {
  it.each([[Network.Mainnet, 'cat21-wallet-history-mainnet'], [Network.Regtest, 'cat21-wallet-history-regtest']])('%s keeps its list under %s', async (network, key) => {
    TestBed.configureTestingModule({ providers: [{ provide: bitcoinNetwork, useValue: network }] });
    const { storage, earlier } = TestBed.inject(walletHistory);
    await storage.save([{ kept: true }]);
    expect({ ...localStorage }).toEqual({ [key]: '[{"kept":true}]' });
    expect(await storage.load()).toEqual([{ kept: true }]);
    expect(earlier).toBeNull();
  });
});

describe('txStatus', () => {
  const g = globalThis as { fetch?: typeof fetch };
  const original = g.fetch;
  afterEach(() => { g.fetch = original; });

  it('asks <mempoolApiUrl>/api/tx/<txid>', async () => {
    const urls: string[] = [];
    g.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return { ok: true, status: 200, text: async () => JSON.stringify({ txid: 'ab'.repeat(32), status: { confirmed: false } }) } as Response;
    }) as typeof fetch;
    TestBed.configureTestingModule({ providers: [{ provide: cat21Config, useValue: { mempoolApiUrl: 'https://node.test' } }] });
    expect(await TestBed.inject(txStatus)('ab'.repeat(32))).toBe('mempool');
    expect(urls).toEqual([`https://node.test/api/tx/${'ab'.repeat(32)}`]);
  });
});
