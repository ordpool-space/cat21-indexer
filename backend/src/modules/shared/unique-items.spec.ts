/**
 * @test-kind unit
 * Real:   hasUniqueItems, and @UniqueItems on the cats of CreateAskDto and CreateBidDto through class-validator
 * Faked:  nothing
 * Proves: a list with a repeated item is refused by both DTOs, and the check reads each item once
 */
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { CreateAskDto } from '../asks/dto/create-ask.dto';
import { CreateBidDto } from '../bids/dto/create-bid.dto';
import { hasUniqueItems } from './unique-items';

describe('hasUniqueItems', () => {
  it.each<[unknown, boolean]>([
    [[], true],
    [[42], true],
    [[0, 42, 100], true],
    [[42, 42], false],
    [[0, 42, 100, 0], false],
    ['42', false],
    [undefined, false],
  ])('%j: %s', (value, expected) => {
    expect(hasUniqueItems(value)).toBe(expected);
  });

  it('reads each item of a list once', () => {
    let reads = 0;
    const list = new Proxy(Array.from({ length: 1_000 }, (_, i) => i), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    expect(hasUniqueItems(list)).toBe(true);
    expect(reads).toBe(1_000);
  });
});

describe.each([['CreateAskDto', CreateAskDto], ['CreateBidDto', CreateBidDto]])('%s.cats', (_name, Dto) => {
  const catsErrors = (cats: number[]) =>
    validateSync(plainToInstance<object, object>(Dto, { cats })).find((e) => e.property === 'cats')?.constraints;

  it('refuses a cat listed twice', () => {
    expect(catsErrors([42, 7, 42])).toEqual({ uniqueItems: "All cats's elements must be unique" });
  });

  it('accepts cats listed once', () => {
    expect(catsErrors([7, 42])).toBeUndefined();
  });
});
