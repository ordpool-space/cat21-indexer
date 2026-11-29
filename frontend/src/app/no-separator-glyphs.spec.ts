/**
 * @test-kind unit
 * Real:   every source file under src/ (templates, code, styles, specs, comments)
 * Proves: no middle dot (U+00B7) and no em-dash (U+2014) anywhere in the
 *         source, the family rule of HQ FORM-CONCEPT.md 86edf13: parts go on
 *         their own line, into their own column, or into a sentence with a
 *         comma. Text that comes from data (rune names, SDK strings) is not in
 *         the source and is not checked here.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC_DIR = join(process.cwd(), 'src');

/**
 * The OpenAPI client is generated from the backend's Swagger and never edited
 * by hand; its text is the backend's, and the backend sweep regenerates it.
 */
const GENERATED_CLIENT = join(SRC_DIR, 'app', 'shared', 'cat21-api');

/** The banned glyphs, written as escapes so this file passes its own check. */
const BANNED = /[\u00b7\u2014]/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === GENERATED_CLIENT) return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|html|scss|css|json)$/.test(name) ? [path] : [];
  });
}

/** Every line holding a banned glyph, as `<file>:<line>: <text>`. */
function separatorGlyphLines(files: string[]): string[] {
  return files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, i) => (BANNED.test(line) ? [`${relative(SRC_DIR, file)}:${i + 1}: ${line.trim()}`] : [])),
  );
}

describe('no separator glyphs in the source (FORM-CONCEPT 86edf13)', () => {
  it('reads the whole source tree, templates and styles included', () => {
    const files = sourceFiles(SRC_DIR);
    // A walk that finds nothing would pass every check; the tree holds hundreds.
    expect(files.length).toBeGreaterThan(150);
    expect(files.some((f) => f.endsWith('.html'))).toBe(true);
    expect(files.some((f) => f.endsWith('.scss'))).toBe(true);
  });

  it('no file holds a middle dot or an em-dash', () => {
    expect(separatorGlyphLines(sourceFiles(SRC_DIR))).toEqual([]);
  });
});
