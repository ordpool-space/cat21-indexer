/**
 * @test-kind unit
 * Real:   every template and code file under src/app
 * Proves: a bitcoin amount is written by the SDK's formatters
 *         (`formatSatAmount`, `formatSatsWithUsd`, `formatBitcoinAmount`),
 *         never by hand, so it reads the same on every page of the family
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const APP_DIR = join(process.cwd(), 'src', 'app');

/** Generated from the backend's Swagger. */
const GENERATED_CLIENT = join(APP_DIR, 'shared', 'cat21-api');

function siteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === GENERATED_CLIENT) return [];
    if (statSync(path).isDirectory()) return siteFiles(path);
    return /\.(ts|html)$/.test(name) && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

/** An interpolated value with its unit typed behind it. A fee rate ("sat/vB") is not an amount. */
const UNIT_BY_HAND = /\{([^{}]*)\}\}?(?:&nbsp;|\\u00a0|\s)*(?:sats?|BTC)\b(?!\/)/g;
/** A sat value through Angular's number pipe, which follows the locale. */
const SATS_THROUGH_THE_PIPE = /\{\{[^{}|]*sats?\b[^{}|]*\|\s*number/gi;
const LOCALE_NUMBER = /\.toLocaleString\(|Intl\.NumberFormat/g;

function byHand(source: string): string[] {
  // `formatBitcoinAmount` returns the number alone, so its unit stands in the text.
  const units = [...source.matchAll(UNIT_BY_HAND)].filter(([, value]) => !value.includes('formatBitcoinAmount(')).map(([all]) => all);
  // A sat's own number names the sat, it is not an amount.
  const piped = (source.match(SATS_THROUGH_THE_PIPE) ?? []).filter((hit) => !/\{\{\s*sat\(\)/.test(hit));
  return [...units, ...piped, ...(source.match(LOCALE_NUMBER) ?? [])];
}

describe('bitcoin amounts come from the SDK', () => {
  it('no file of the site formats an amount by hand', () => {
    const found = siteFiles(APP_DIR).flatMap((file) => byHand(readFileSync(file, 'utf8')).map((hit) => `${relative(APP_DIR, file)}: ${hit}`));
    expect(found).toEqual([]);
  });

  it.each([
    ['{{ total() | number }} sats'],
    ['{{ bid.bidSats.toLocaleString() }} sats'],
    ['{{ btc() | number:\'1.2-2\' }} BTC'],
    ['{{ fee }}&nbsp;sat'],
    ['{{ fee }}\n    sat'],
    ['`at least ${floor} sats.`'],
    ['{{ priceSats() | number }}'],
    ['new Intl.NumberFormat(locale)'],
  ])('finds %s', (source) => {
    expect(byHand(source)).not.toEqual([]);
  });

  it.each([
    ['{{ formatSatAmount(bid.bidSats) }}'],
    ['{{ formatBitcoinAmount(btc()) }}&nbsp;BTC'],
    ['{{ rate | number }} sat/vB'],
    ['Sat {{ sat() | number }}'],
    ['{{ totalCats | number }} cats'],
  ])('lets %s through', (source) => {
    expect(byHand(source)).toEqual([]);
  });
});
