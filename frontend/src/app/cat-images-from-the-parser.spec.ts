/**
 * @test-kind unit
 * Real:   every template, style and code file under src/
 * Proves: the site shows the parser's own SVG of a cat (`image.svg`), never
 *         `image.webp`, the copy the backend renders from it
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC_DIR = join(process.cwd(), 'src');

/** Generated from the backend's Swagger, which documents every image route. */
const GENERATED_CLIENT = join(SRC_DIR, 'app', 'shared', 'cat21-api');

function siteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === GENERATED_CLIENT) return [];
    if (statSync(path).isDirectory()) return siteFiles(path);
    return /\.(ts|html|scss)$/.test(name) && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

const filesNaming = (what: RegExp): string[] =>
  siteFiles(SRC_DIR).filter((file) => what.test(readFileSync(file, 'utf8'))).map((file) => relative(SRC_DIR, file)).sort();

describe('cat images come from the parser', () => {
  it('no file of the site asks for a rendered cat', () => {
    expect(filesNaming(/webp/i)).toEqual([]);
  });

  it('gallery, orderbook and cat view ask for the SVG', () => {
    expect(filesNaming(/\/image\.svg/)).toEqual(expect.arrayContaining([
      'app/cat-gallery/cat-gallery.html',
      'app/cat21-viewer/cat21-viewer.ts',
      'app/orderbook/orderbook.html',
    ]));
  });
});
