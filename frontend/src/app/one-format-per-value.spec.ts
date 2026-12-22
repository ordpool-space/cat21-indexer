/**
 * @test-kind unit
 * Real:   every template and code file under src/app
 * Proves: a bitcoin amount is written by the SDK's formatters
 *         (`formatSatAmount`, `formatSatsWithUsd`, `formatBitcoinAmount`),
 *         never by hand, and counts, fee rates, dates and shortened ids have
 *         one form each, so they read the same on every page of the family
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const APP_DIR = join(process.cwd(), 'src', 'app');

/** Generated from the backend's Swagger. */
const GENERATED_CLIENT = join(APP_DIR, 'shared', 'cat21-api');

/** Helpers of the specs, never shipped. */
const SPEC_HELPERS = join(APP_DIR, 'testing');

function siteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === GENERATED_CLIENT || path === SPEC_HELPERS) return [];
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

/** Angular's number pipe: a count goes through `count`, a rate through `feeRate`, a block height or sat number stands as it is. */
const NUMBER_PIPE = /\{\{[^{}]*\|\s*number\b/g;
/** The two date forms: the day, and the day with the time in the reader's zone. */
const DATE_FORMS = ["'yyyy-MM-dd'", "'yyyy-MM-dd HH:mm'"];
const DATE_PIPE = /\|\s*date\b(?:\s*:\s*('[^']*'))?/g;
/** An id cut by hand instead of by `shortenIdentifier`. */
const CUT_BY_HAND = /\.(?:slice|substring|substr)\([^)]*\)\s*\}{1,2}\s*(?:…|\.\.\.|&hellip;)/g;

function otherForms(source: string): string[] {
  const dates = [...source.matchAll(DATE_PIPE)].filter(([, form]) => !DATE_FORMS.includes(form)).map(([all]) => all);
  return [...(source.match(NUMBER_PIPE) ?? []), ...dates, ...(source.match(CUT_BY_HAND) ?? [])];
}

describe('counts, rates, dates and ids have one form', () => {
  it('no file of the site writes another one', () => {
    const found = siteFiles(APP_DIR).flatMap((file) => otherForms(readFileSync(file, 'utf8')).map((hit) => `${relative(APP_DIR, file)}: ${hit}`));
    expect(found).toEqual([]);
  });

  it.each([
    ['{{ total() | number }} cats'],
    ["{{ rate | number: '1.1-1' }} sat/vB"],
    ["{{ at | date: 'medium' }}"],
    ['{{ at | date }}'],
    ["{{ at | date:'HH:mm' }}"],
    ['`${addr.slice(0, 8)}…${addr.slice(-6)}`'],
    ['{{ id.slice(0, 12) }}…'],
  ])('finds %s', (source) => {
    expect(otherForms(source)).not.toEqual([]);
  });

  it.each([
    ['{{ total() | count }} cats'],
    ['{{ rate | feeRate }}'],
    ["{{ at | date: 'yyyy-MM-dd' }}"],
    ["{{ at | date: 'yyyy-MM-dd HH:mm' }}"],
    ['{{ txid | shortenString }}'],
    ['Block {{ blockHeight() }}'],
  ])('lets %s through', (source) => {
    expect(otherForms(source)).toEqual([]);
  });
});

/**
 * Shortened ids a finger cannot open: each element printing one needs the full
 * value in its title and must be, or stand in, a link, or have a copy button
 * beside it (the wallet menu).
 */
function withoutFullValue(html: string): string[] {
  const doc = new DOMParser().parseFromString(html.replace(/@(if|else|for|switch|case|empty|default)\b[^{]*\{|\{\{[^{}]*\|\s*shortenString[^{}]*\}\}/g, (hit) => (hit.startsWith('{{') ? 'SHORTENED' : ' ')), 'text/html');
  return [...doc.querySelectorAll('*')]
    .filter((el) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && /SHORTENED|\{\{ shortAddress\(/.test(n.textContent ?? '')))
    .filter((el) => !el.hasAttribute('[title]') || !(el.closest('a') || el.parentElement?.querySelector('.copy-btn')))
    .map((el) => el.outerHTML);
}

/** The template of a file: an html file whole, a component's inline template. */
function templateOf(file: string): string {
  const source = readFileSync(file, 'utf8');
  return file.endsWith('.html') ? source : (/template: `([^`]*)`/.exec(source)?.[1] ?? '');
}

describe('a shortened id gives its full value to a mouse and to a finger', () => {
  it('on every page', () => {
    expect(siteFiles(APP_DIR).flatMap((file) => withoutFullValue(templateOf(file)).map((hit) => `${relative(APP_DIR, file)}: ${hit}`))).toEqual([]);
  });

  it.each([
    ['<code [title]="id">{{ id | shortenString }}</code>'],
    ['<a [href]="x">{{ id | shortenString }}</a>'],
    ['@if (id) { <code>{{ id | shortenString }}</code> }'],
    ['<code [title]="a">{{ shortAddress(a) }}</code>'],
  ])('finds %s', (html) => {
    expect(withoutFullValue(html)).toHaveLength(1);
  });

  it.each([
    ['<a [href]="x" [title]="id">{{ id | shortenString }}</a>'],
    ['<a [href]="x"><code [title]="id">{{ id | shortenString }}</code></a>'],
    ['<div><code [title]="a">{{ shortAddress(a) }}</code><button class="copy-btn">copy</button></div>'],
  ])('lets %s through', (html) => {
    expect(withoutFullValue(html)).toEqual([]);
  });
});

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
