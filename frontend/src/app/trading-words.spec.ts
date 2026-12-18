/**
 * @test-kind unit
 * Real:   every template (.html) and every string literal of the app's code (.ts, specs excluded) under src/
 * Proves: the copy speaks the trader's words (HQ FAMILY_UX "Trading speaks the trader's words: orderbook,
 *         bid, ask"): never "offer" and never "marketplace". The one allowed form is the hint
 *         "(known as an offer in ord)". Text inside <code> and <pre> (an ord command such as
 *         `ord wallet offer create`) and comments are not copy and are not checked. Text that comes from data
 *         or the SDK is not in the source and is not checked here.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC_DIR = join(process.cwd(), 'src');

/** Generated from the backend's Swagger, never edited by hand (repo rule "Never test code-generated code"). */
const GENERATED_CLIENT = join(SRC_DIR, 'app', 'shared', 'cat21-api');

const BANNED = /\b(offers?|marketplaces?)\b/i;

/** The hint FAMILY_UX allows, once per screen, where a reader may know ord. */
const ALLOWED = /\(([^()]*, )?known as an offer in ord\)/gi;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === GENERATED_CLIENT) return [];
    if (statSync(path).isDirectory()) return files(path);
    if (name.endsWith('.spec.ts')) return [];
    return /\.(ts|html)$/.test(name) ? [path] : [];
  });
}

/** A removed block keeps its line breaks, so a reported line number is the file's. */
const blank = (m: string): string => m.replace(/[^\n]/g, ' ');

/** A template's copy: comments, <code> and <pre> removed. */
function templateCopy(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/<pre\b[\s\S]*?<\/pre>/gi, blank)
    .replace(/<code\b[\s\S]*?<\/code>/gi, blank);
}

/** The string literals of a code file, comments removed first. */
function codeCopy(ts: string): string {
  const withoutComments = ts
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|\s)\/\/.*$/gm, '$1');
  return (withoutComments.match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n');
}

/** Every line of copy that still holds a banned word after the allowed hint is taken out. */
function bannedLines(name: string, copy: string): string[] {
  return copy
    .split('\n')
    .flatMap((line, i) => (BANNED.test(line.replace(ALLOWED, '')) ? [`${name}:${i + 1}: ${line.trim()}`] : []));
}

function violations(): string[] {
  return files(SRC_DIR).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const copy = file.endsWith('.html') ? templateCopy(text) : codeCopy(text);
    return bannedLines(relative(SRC_DIR, file), copy);
  });
}

describe('trading copy speaks orderbook, bid and ask (FAMILY_UX)', () => {
  it('reads the templates and the code', () => {
    const found = files(SRC_DIR);
    // A walk that finds nothing would pass every check.
    expect(found.some((f) => f.endsWith('trade-landing.html'))).toBe(true);
    expect(found.some((f) => f.endsWith('place-bid.ts'))).toBe(true);
  });

  it('finds the banned words in copy and leaves the allowed hint, commands and comments alone', () => {
    expect(bannedLines('t', templateCopy('<h2>Make an offer</h2>'))).toEqual(['t:1: <h2>Make an offer</h2>']);
    expect(bannedLines('t', templateCopy('<p>A peer-to-peer marketplace</p>'))).toHaveLength(1);
    expect(bannedLines('t', codeCopy("const s = 'Offers are safe to share';"))).toHaveLength(1);
    expect(bannedLines('t', templateCopy('<p>A bid (known as an offer in ord).</p>'))).toEqual([]);
    expect(bannedLines('t', templateCopy('<p>Name your price (a bid, known as an offer in ord).</p>'))).toEqual([]);
    expect(bannedLines('t', templateCopy('<pre><code>ord wallet offer create</code></pre>'))).toEqual([]);
    expect(bannedLines('t', templateCopy('<!-- ord offer create -->'))).toEqual([]);
    expect(bannedLines('t', codeCopy("// ord's `offer accept`\nconst x = 1;"))).toEqual([]);
  });

  it('no template and no string literal says "offer" or "marketplace"', () => {
    expect(violations()).toEqual([]);
  });
});
