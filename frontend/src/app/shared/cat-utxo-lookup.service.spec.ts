/**
 * @test-kind unit
 * Real:   CatUtxoLookupService
 * Faked:  OrdApiService, the generated cat21 ApiService, HttpClient -> jest.fn() (hand-written answers)
 * Proves: holdings, the target cat and the deep-link holding resolve from ord and electrs, fail closed when the two disagree, and drop what cannot be read
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom, of, throwError } from 'rxjs';
import { hex } from '@scure/base';
import { cat21OrdKeyOfCat, type CatId } from 'ordpool-sdk';
import { cat21Config } from './sdk-tokens';

import { ApiService } from './cat21-api/api/api.service';
import { CatUtxoLookupService } from './cat-utxo-lookup.service';
import {
  OrdAddressResponse,
  OrdApiService,
  OrdInscriptionResponse,
  OrdOutputResponse,
} from './ord-api.service';

describe('CatUtxoLookupService', () => {
  let service: CatUtxoLookupService;
  let ordApi: { getAddress: jest.Mock; getCat: jest.Mock; getOutput: jest.Mock };
  let cat21Api: { catsControllerGetCatByNumber: jest.Mock };
  let http: { get: jest.Mock };

  beforeEach(() => {
    ordApi = {
      getAddress: jest.fn(),
      getCat: jest.fn(),
      getOutput: jest.fn(),
    };
    cat21Api = {
      catsControllerGetCatByNumber: jest.fn(),
    };
    http = { get: jest.fn() };
    TestBed.configureTestingModule({
      providers: [
        CatUtxoLookupService,
        { provide: OrdApiService, useValue: ordApi },
        { provide: ApiService, useValue: cat21Api },
        { provide: HttpClient, useValue: http },
        {
          provide: cat21Config,
          useValue: {
            mempoolApiUrl: 'https://api.ordpool.space',
            cat21ApiUrl: 'https://backend2.cat21.space',
            ordApiUrl: 'https://ord.ordpool.space',
            cat21OrdApiUrl: 'https://ord.cat21.space',
          },
        },
      ],
    });
    service = TestBed.inject(CatUtxoLookupService);
  });

  describe('getMyHoldings', () => {
    it('returns an empty list when ord reports no cats at the address', async () => {
      ordApi.getAddress.mockReturnValue(of<OrdAddressResponse>({
        outputs: [],
        cats: [],
        cat_numbers: [],
        sat_balance: 0,
      }));
      const result = await firstValueFrom(service.getMyHoldings('bc1pSeller'));
      expect(result).toEqual([]);
    });

    it('reads the cat UTXO real value from electrs (not a hardcoded 546)', async () => {
      const txid = 'a'.repeat(64);
      const catKey = `${txid}i0`;
      ordApi.getAddress.mockReturnValue(of<OrdAddressResponse>({
        outputs: [`${txid}:0`],
        cats: [catKey],
        cat_numbers: [42],
        sat_balance: 987,
      }));
      ordApi.getCat.mockReturnValue(of<OrdInscriptionResponse>({
        id: catKey,
        number: 42,
        address: 'bc1pSeller',
        satpoint: `${txid}:0:0`,
        sat: 1234567890,
      }));
      // A deliberately non-546 value so the assertion proves the real
      // electrs value flows through, not an assumed postage.
      http.get.mockReturnValue(of({
        txid,
        vout: [{ scriptpubkey: '5120' + 'a'.repeat(64), value: 987 }],
      }));

      const result = await firstValueFrom(service.getMyHoldings('bc1pSeller'));
      expect(result).toEqual([
        {
          catNumber: 42,
          txid,
          vout: 0,
          value: 987,
          catId: txid,
        },
      ]);
    });

    it('parses satpoints correctly when the offset is non-zero (treats outpoint regardless)', async () => {
      const txid = 'b'.repeat(64);
      const catKey = `${txid}i0`;
      ordApi.getAddress.mockReturnValue(of<OrdAddressResponse>({
        outputs: [`${txid}:1`],
        cats: [catKey],
        cat_numbers: [7],
        sat_balance: 546,
      }));
      ordApi.getCat.mockReturnValue(of<OrdInscriptionResponse>({
        id: catKey,
        number: 7,
        address: 'bc1pSeller',
        // Non-zero offset; the SDK doesn't carry offset on Cat21Holding
        // (CAT-21 always sits at sat 0 by FIFO), so we just extract
        // txid:vout regardless of what the offset says.
        satpoint: `${txid}:1:546`,
        sat: 9876543210,
      }));
      // Real value read from the cat's actual vout (index 1); distinct
      // sentinel proves it comes from electrs, not an assumed 546.
      http.get.mockReturnValue(of({
        txid,
        vout: [
          { scriptpubkey: '00', value: 111 },
          { scriptpubkey: '5120' + 'b'.repeat(64), value: 1234 },
        ],
      }));

      const result = await firstValueFrom(service.getMyHoldings('bc1pSeller'));
      expect(result[0]).toEqual(
        expect.objectContaining({ txid, vout: 1, value: 1234 }),
      );
    });

    it('derives the cat number from the inscription response, not the positional cat_numbers[i] array', async () => {
      // Regression for finding #14: cats[i] was paired with cat_numbers[i]
      // by index. If ord ever returns the two arrays in different orders
      // (e.g. cats sorted by satpoint, cat_numbers numeric), the wrong
      // cat number gets attached to the wrong inscription. Fix uses
      // `insc.number` from each per-inscription round-trip, so a
      // mis-aligned cat_numbers array is IGNORED. This test wires
      // cat_numbers as [999, 888] but the inscription responses report
      // 42 and 7, the holdings must reflect the inscription responses.
      const txidA = 'e'.repeat(64);
      const txidB = 'f'.repeat(64);
      const inscA = `${txidA}i0`;
      const inscB = `${txidB}i0`;

      ordApi.getAddress.mockReturnValue(of<OrdAddressResponse>({
        outputs: [`${txidA}:0`, `${txidB}:0`],
        cats: [inscA, inscB],
        cat_numbers: [999, 888],
        sat_balance: 1092,
      }));
      ordApi.getCat.mockImplementation((catId: unknown, id = cat21OrdKeyOfCat(catId as CatId)) => {
        if (id === inscA) {
          return of<OrdInscriptionResponse>({
            id: inscA,
            number: 42,
            address: 'bc1pSeller',
            satpoint: `${txidA}:0:0`,
            sat: 1,
          });
        }
        return of<OrdInscriptionResponse>({
          id: inscB,
          number: 7,
          address: 'bc1pSeller',
          satpoint: `${txidB}:0:0`,
          sat: 2,
        });
      });
      // Each cat's value comes from its own electrs tx lookup.
      http.get.mockImplementation((url: unknown) => {
        const u = String(url);
        if (u.includes(txidA)) {
          return of({ txid: txidA, vout: [{ scriptpubkey: '51', value: 546 }] });
        }
        return of({ txid: txidB, vout: [{ scriptpubkey: '51', value: 600 }] });
      });

      const result = await firstValueFrom(service.getMyHoldings('bc1pSeller'));
      const numbers = result.map((h) => h.catNumber).sort((a, b) => a - b);
      expect(numbers).toEqual([7, 42]);
    });

    it('drops a cat whose satpoint cannot be parsed (does not poison the whole list)', async () => {
      const cleanTxid = 'c'.repeat(64);
      const cleanInscription = `${cleanTxid}i0`;
      const brokenInscription = `${'d'.repeat(64)}i0`;

      ordApi.getAddress.mockReturnValue(of<OrdAddressResponse>({
        outputs: [],
        cats: [cleanInscription, brokenInscription],
        cat_numbers: [1, 2],
        sat_balance: 1092,
      }));
      ordApi.getCat.mockImplementation((catId: unknown, id = cat21OrdKeyOfCat(catId as CatId)) => {
        if (id === cleanInscription) {
          return of<OrdInscriptionResponse>({
            id: cleanInscription,
            number: 1,
            address: 'bc1pSeller',
            satpoint: `${cleanTxid}:0:0`,
            sat: 100,
          });
        }
        return of<OrdInscriptionResponse>({
          id: brokenInscription,
          number: 2,
          address: 'bc1pSeller',
          satpoint: 'this-is-not-a-valid-satpoint',
          sat: 200,
        });
      });
      // Only the clean cat reaches the electrs lookup; the broken-satpoint
      // cat short-circuits to null before any tx fetch.
      http.get.mockReturnValue(of({
        txid: cleanTxid,
        vout: [{ scriptpubkey: '51', value: 546 }],
      }));

      const result = await firstValueFrom(service.getMyHoldings('bc1pSeller'));
      expect(result).toEqual([
        expect.objectContaining({ catNumber: 1, txid: cleanTxid }),
      ]);
    });

    it('drops a cat whose electrs value lookup errors, keeping the rest (partial outage does not empty the picker)', async () => {
      const okTxid = 'a'.repeat(64);
      const failTxid = 'b'.repeat(64);
      const okInsc = `${okTxid}i0`;
      const failInsc = `${failTxid}i0`;

      ordApi.getAddress.mockReturnValue(of<OrdAddressResponse>({
        outputs: [],
        cats: [okInsc, failInsc],
        cat_numbers: [1, 2],
        sat_balance: 1092,
      }));
      ordApi.getCat.mockImplementation((catId: unknown, id = cat21OrdKeyOfCat(catId as CatId)) =>
        of<OrdInscriptionResponse>({
          id: id === okInsc ? okInsc : failInsc,
          number: id === okInsc ? 1 : 2,
          address: 'bc1pSeller',
          satpoint: `${id === okInsc ? okTxid : failTxid}:0:0`,
          sat: 1,
        }),
      );
      // electrs returns the value for the OK tx but 502s for the other one.
      http.get.mockImplementation((url: unknown) =>
        String(url).includes(okTxid)
          ? of({ txid: okTxid, vout: [{ scriptpubkey: '51', value: 546 }] })
          : throwError(() => new Error('502')),
      );

      const result = await firstValueFrom(service.getMyHoldings('bc1pSeller'));
      // The failed cat is dropped; the successful one still shows (list not emptied).
      expect(result).toEqual([
        expect.objectContaining({ catNumber: 1, txid: okTxid }),
      ]);
    });
  });

  describe('getCatIdByNumber', () => {
    it('answers the mint txid the indexer names, also for cat 0', async () => {
      cat21Api.catsControllerGetCatByNumber.mockReturnValue(of({ catNumber: 0, txHash: 'AB'.repeat(32) }));
      expect(await firstValueFrom(service.getCatIdByNumber(0))).toBe('ab'.repeat(32));
      expect(cat21Api.catsControllerGetCatByNumber.mock.calls).toEqual([[0]]);
    });

    it.each([404, 400])('answers null when the indexer says %i: no cat has the number', async (status) => {
      cat21Api.catsControllerGetCatByNumber.mockReturnValue(throwError(() => new HttpErrorResponse({ status })));
      expect(await firstValueFrom(service.getCatIdByNumber(999_999))).toBeNull();
    });

    it.each([503, 429, 0])('fails when the indexer gives no answer (%i)', async (status) => {
      cat21Api.catsControllerGetCatByNumber.mockReturnValue(throwError(() => new HttpErrorResponse({ status })));
      await expect(firstValueFrom(service.getCatIdByNumber(7))).rejects.toMatchObject({ status });
    });
  });

  describe('getTargetByNumber', () => {
    function setupHappyPath(catNumber: number) {
      const mintTxHash = 'e'.repeat(64);
      const currentTxid = 'f'.repeat(64);
      const catKey = `${mintTxHash}i0`;
      const scriptHex = '5120' + 'a'.repeat(64);
      cat21Api.catsControllerGetCatByNumber.mockReturnValue(of({ txHash: mintTxHash }));
      ordApi.getCat.mockReturnValue(of<OrdInscriptionResponse>({
        id: catKey,
        number: catNumber,
        address: 'bc1pSellerCurrent',
        satpoint: `${currentTxid}:0:0`,
        sat: 100,
      }));
      ordApi.getOutput.mockReturnValue(of<OrdOutputResponse>({
        outpoint: `${currentTxid}:0`,
        address: 'bc1pSellerCurrent',
        script_pubkey: scriptHex,
        cats: [catKey],
        sat_ranges: [[100, 646]],
      }));
      http.get.mockReturnValue(of({
        txid: currentTxid,
        vout: [
          { scriptpubkey: scriptHex, scriptpubkey_address: 'bc1pSellerCurrent', value: 546 },
        ],
      }));
      return { mintTxHash, currentTxid, catKey, scriptHex };
    }

    it('resolves all four sources into a BidTargetCat when ord + esplora agree', async () => {
      const { currentTxid, scriptHex } = setupHappyPath(42);
      const result = await firstValueFrom(service.getTargetByNumber(42));
      expect(result).not.toBeNull();
      expect(result!.target.catNumber).toBe(42);
      expect(result!.target.txid).toBe(currentTxid);
      expect(result!.target.vout).toBe(0);
      expect(result!.target.value).toBe(546);
      expect(result!.target.scriptPubKey).toEqual(hex.decode(scriptHex));
      expect(result!.sellerAddress).toBe('bc1pSellerCurrent');
    });

    it('uses the real electrs value for the target (proves value is not hardcoded 546)', async () => {
      const { currentTxid, scriptHex } = setupHappyPath(42);
      // ord + esplora agree on scriptPubKey; esplora reports a non-546
      // value, which must flow into target.value unchanged so the seller
      // signs the input over its real amount.
      http.get.mockReturnValue(of({
        txid: currentTxid,
        vout: [
          { scriptpubkey: scriptHex, scriptpubkey_address: 'bc1pSellerCurrent', value: 1000 },
        ],
      }));
      const result = await firstValueFrom(service.getTargetByNumber(42));
      expect(result).not.toBeNull();
      expect(result!.target.value).toBe(1000);
    });

    it('is no target when ord knows the mint under another number', async () => {
      setupHappyPath(43);
      expect(await firstValueFrom(service.getTargetByNumber(42))).toBeNull();
      expect(ordApi.getOutput).not.toHaveBeenCalled();
    });

    it('fails closed when esplora reports a different scriptPubKey than ord (oracle disagreement: audit C1)', async () => {
      const { currentTxid } = setupHappyPath(42);
      http.get.mockReturnValue(of({
        txid: currentTxid,
        vout: [
          // ord said `5120` + 64 a's; we lie via esplora to simulate ord-side poisoning.
          { scriptpubkey: '0014' + 'b'.repeat(40), scriptpubkey_address: 'bc1pSellerCurrent', value: 546 },
        ],
      }));
      const result = await firstValueFrom(service.getTargetByNumber(42));
      expect(result).toBeNull();
    });

    it('fails closed when esplora reports a different owning address than ord (oracle disagreement: audit C1)', async () => {
      const { currentTxid, scriptHex } = setupHappyPath(42);
      http.get.mockReturnValue(of({
        txid: currentTxid,
        vout: [
          { scriptpubkey: scriptHex, scriptpubkey_address: 'bc1pAttacker', value: 546 },
        ],
      }));
      const result = await firstValueFrom(service.getTargetByNumber(42));
      expect(result).toBeNull();
    });

    it('accepts when esplora omits scriptpubkey_address (non-standard script) but scriptPubKey matches', async () => {
      const { currentTxid, scriptHex } = setupHappyPath(42);
      http.get.mockReturnValue(of({
        txid: currentTxid,
        vout: [
          { scriptpubkey: scriptHex, value: 546 }, // no scriptpubkey_address
        ],
      }));
      const result = await firstValueFrom(service.getTargetByNumber(42));
      expect(result).not.toBeNull();
      // This is the branch where esplora has NO address to cross-check, so
      // `sellerAddress` MUST fall back to ord's `insc.address`. Pin it: a
      // regression sourcing it from the (here-undefined) esplora address would
      // still be non-null and slip past `not.toBeNull()` alone.
      expect(result!.sellerAddress).toBe('bc1pSellerCurrent');
      expect(result!.target.txid).toBe(currentTxid);
      expect(result!.target.vout).toBe(0);
      expect(result!.target.value).toBe(546);
      expect(result!.target.scriptPubKey).toEqual(hex.decode(scriptHex));
    });

    it('returns null when ord reports no current address (cat is at OP_RETURN / lost)', async () => {
      cat21Api.catsControllerGetCatByNumber.mockReturnValue(of({ txHash: 'a'.repeat(64) }));
      ordApi.getCat.mockReturnValue(of<OrdInscriptionResponse>({
        id: `${'a'.repeat(64)}i0`,
        number: 5,
        address: null,
        satpoint: `${'b'.repeat(64)}:0:0`,
        sat: 1,
      }));
      const result = await firstValueFrom(service.getTargetByNumber(5));
      expect(result).toBeNull();
    });

    it('returns null when the output endpoint omits script_pubkey', async () => {
      const { currentTxid } = setupHappyPath(5);
      ordApi.getOutput.mockReturnValue(of<OrdOutputResponse>({
        outpoint: `${currentTxid}:0`,
        address: 'bc1pSellerCurrent',
        script_pubkey: '',
        cats: [],
        sat_ranges: [],
      }));
      const result = await firstValueFrom(service.getTargetByNumber(5));
      expect(result).toBeNull();
    });

    it('returns null when esplora has no vout at the index ord pointed at', async () => {
      setupHappyPath(5);
      http.get.mockReturnValue(of({ txid: 'f'.repeat(64), vout: [] }));
      const result = await firstValueFrom(service.getTargetByNumber(5));
      expect(result).toBeNull();
    });

    it('propagates indexer errors (cat number not found)', async () => {
      cat21Api.catsControllerGetCatByNumber.mockReturnValue(throwError(() => new Error('404')));
      await expect(firstValueFrom(service.getTargetByNumber(99999))).rejects.toThrow('404');
    });
  });

  describe('getOwnedHoldingByOutpoint (deep-link resolver, ownership-gated)', () => {
    const OWNER = 'bcrt1powneraddressaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    it('resolves the outpoint with the REAL electrs value (not an assumed 546) when owned', async () => {
      const txid = 'a'.repeat(64);
      // non-546 sentinel at vout 1 proves the real value flows through.
      http.get.mockReturnValue(of({
        txid,
        vout: [
          { scriptpubkey: '51', value: 111, scriptpubkey_address: 'bcrt1psomeoneelse' },
          { scriptpubkey: '5120' + 'a'.repeat(64), value: 3210, scriptpubkey_address: OWNER },
        ],
      }));
      const result = await firstValueFrom(service.getOwnedHoldingByOutpoint(txid, 1, OWNER));
      expect(result).toEqual({ txid, vout: 1, value: 3210 });
    });

    it('returns null (fail closed) when the outpoint is held by a DIFFERENT address', async () => {
      const txid = 'd'.repeat(64);
      http.get.mockReturnValue(of({
        txid,
        vout: [{ scriptpubkey: '5120' + 'a'.repeat(64), value: 3210, scriptpubkey_address: 'bcrt1psomeoneelse' }],
      }));
      const result = await firstValueFrom(service.getOwnedHoldingByOutpoint(txid, 0, OWNER));
      expect(result).toBeNull();
    });

    it('returns null (fail closed) when electrs omits the address field (non-standard script)', async () => {
      const txid = 'e'.repeat(64);
      http.get.mockReturnValue(of({
        txid,
        vout: [{ scriptpubkey: '6a', value: 3210 }],
      }));
      const result = await firstValueFrom(service.getOwnedHoldingByOutpoint(txid, 0, OWNER));
      expect(result).toBeNull();
    });

    it('returns null when the vout does not exist at that tx', async () => {
      const txid = 'b'.repeat(64);
      http.get.mockReturnValue(of({ txid, vout: [] }));
      const result = await firstValueFrom(service.getOwnedHoldingByOutpoint(txid, 0, OWNER));
      expect(result).toBeNull();
    });

    it('returns null when electrs does not know the transaction', async () => {
      http.get.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 404, error: 'Transaction not found' })));
      const result = await firstValueFrom(service.getOwnedHoldingByOutpoint('c'.repeat(64), 0, OWNER));
      expect(result).toBeNull();
    });

    it.each([[503, 'busy'], [0, 'no connection']])('a failed lookup (%i, %s) is an error, never "not yours"', async (status) => {
      http.get.mockReturnValue(throwError(() => new HttpErrorResponse({ status })));
      await expect(firstValueFrom(service.getOwnedHoldingByOutpoint('c'.repeat(64), 0, OWNER))).rejects.toMatchObject({ status });
    });
  });
});
