/**
 * @test-kind unit
 * Real:   every component file under src/app
 * Proves: no two components share one style in a way that keeps `ng build` from ending
 *
 * `@angular/build` (21.2.31) names a component's inline style by its text and its
 * file, and a style file by its path. Two components that ask for the same name
 * at once both get a bundling task, only the later one is remembered, and the
 * other is never closed (`Cache.getOrCreate`, src/tools/esbuild/cache.js): the
 * build finishes, but its process lives on until the CI job runs out of time.
 */
import { describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const APP_DIR = join(process.cwd(), 'src', 'app');

/** The names the build gives the styles of one source file. */
function styleNames(path: string, source: string): string[] {
  const inline = [...source.matchAll(/\bstyles:\s*(`[^`]*`|'[^']*'|"[^"]*")/g)].map((m) => `${path}: ${m[1].slice(1, -1)}`);
  const files = [...source.matchAll(/['"](\.{1,2}\/[^'"]+\.s?css)['"]/g)].map((m) => join(dirname(path), m[1]));
  return [...inline, ...files];
}

const repeated = (names: string[]): string[] => [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];

describe('a style belongs to one component', () => {
  it('finds a repeated inline style and a shared style file', () => {
    const twice = "@Component({ styles: `a { color: inherit; }` }) class A {}\n@Component({ styles: `a { color: inherit; }` }) class B {}";
    expect(repeated(styleNames('x/a.ts', twice))).toEqual(['x/a.ts: a { color: inherit; }']);
    expect(repeated([...styleNames('x/a.ts', "styleUrl: './s.scss'"), ...styleNames('x/y/b.ts', "styleUrls: ['../s.scss']")])).toEqual(['x/s.scss']);
    // The same text in another file is another name.
    expect(repeated([...styleNames('x/a.ts', "styles: 'a{}'"), ...styleNames('x/b.ts', "styles: 'a{}'")])).toEqual([]);
  });

  it('no style of the site is named twice', () => {
    const sources = readdirSync(APP_DIR, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts')).map((f) => join(APP_DIR, f));
    const names = sources.flatMap((path) => styleNames(relative(APP_DIR, path), readFileSync(path, 'utf8')));
    expect(names.length).toBeGreaterThan(20);
    expect(repeated(names)).toEqual([]);
  });
});
