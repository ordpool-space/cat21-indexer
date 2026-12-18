/**
 * @test-kind unit
 * Real:   contentScanFor, the app's providers (appConfig) for cat21Config, Cat21Service and UtxoContentScanner
 * Faked:  nothing; no request is made
 * Proves: the content-scan setting follows the app's network: on mainnet it names mainnet with no switch (the SDK
 *         refuses 'off' there), on a test network it names that network with the build's palindrome switch; the
 *         app's cat21Config carries it, and the SDK classes the app builds from it accept it
 */
import { describe, expect, it } from '@jest/globals';
import { TestBed } from '@angular/core/testing';
import { Cat21Service, Network, UtxoContentScanner } from 'ordpool-sdk';

import { appConfig } from '../app.config';
import { TEST_NETWORK_RARE_PALINDROMES, contentScanFor } from './content-scan';
import { bitcoinNetwork, cat21Config } from './sdk-tokens';

describe('contentScanFor', () => {
  it('mainnet: the network alone, the palindrome check always on', () => {
    expect(contentScanFor(Network.Mainnet)).toEqual({ network: Network.Mainnet });
  });

  it.each([Network.Testnet3, Network.Testnet4, Network.Signet, Network.Regtest])('%s: the network with the build\'s switch', (network) => {
    expect(contentScanFor(network)).toEqual({ network, rarePalindromes: TEST_NETWORK_RARE_PALINDROMES });
  });

  it('the source switch is off; a lane patches it to on (scripts/e2e-lane.sh --palindromes on)', () => {
    expect(TEST_NETWORK_RARE_PALINDROMES).toBe('off');
  });
});

describe('the app wires the setting from its network', () => {
  it('cat21Config names the app\'s network, and Cat21Service and the scanner accept it', () => {
    TestBed.configureTestingModule({ providers: appConfig.providers });
    expect(TestBed.inject(bitcoinNetwork)).toBe(Network.Mainnet);
    expect(TestBed.inject(cat21Config).contentScan).toEqual({ network: Network.Mainnet });
    expect(TestBed.inject(Cat21Service)).toBeInstanceOf(Cat21Service);
    expect(TestBed.inject(UtxoContentScanner)).toBeInstanceOf(UtxoContentScanner);
  });

  it('on a test network the config follows it, so Cat21Service never meets another network', () => {
    TestBed.configureTestingModule({ providers: [...(appConfig.providers ?? []), { provide: bitcoinNetwork, useValue: Network.Regtest }] });
    expect(TestBed.inject(cat21Config).contentScan).toEqual({ network: Network.Regtest, rarePalindromes: 'off' });
    expect(TestBed.inject(Cat21Service)).toBeInstanceOf(Cat21Service);
  });
});
