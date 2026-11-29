/**
 * @test-kind unit
 * Real:   every stylesheet, template and component file under src/
 * Proves: no rounded corners on cat21.space (HQ FAMILY_UX 0792666): every
 *         border-radius in the source is 0, or 50% for a round dot or logo;
 *         Bootstrap stays $enable-rounded: false and its radius variables are 0.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC_DIR = join(process.cwd(), 'src');

/** The generated OpenAPI client holds no styles and is never edited by hand. */
const GENERATED_CLIENT = join(SRC_DIR, 'app', 'shared', 'cat21-api');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === GENERATED_CLIENT) return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(scss|css|html|ts)$/.test(name) && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

/**
 * Every radius declaration whose value is not 0 or 50%: a `border-radius`
 * property (any corner, any casing in an inline style or style binding), a
 * Bootstrap radius variable, or the Sass radius variables.
 */
function roundedDeclarations(files: string[]): string[] {
  const DECLARATION = /(?:border(?:-[a-z]+)*-radius|\$border-radius[a-z-]*|borderRadius)\s*:\s*([^;}\n]+)/gi;
  return files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, i) =>
        [...line.matchAll(DECLARATION)]
          .filter((m) => !/^(0(px|rem|em|%)?|50%)\s*(!important)?\s*['"`,]?\s*$/.test(m[1].trim()))
          .map((m) => `${relative(SRC_DIR, file)}:${i + 1}: ${m[0].trim()}`),
      ),
  );
}

describe('no rounded corners (FAMILY_UX 0792666)', () => {
  const files = sourceFiles(SRC_DIR);

  it('reads every stylesheet and template', () => {
    // A walk that finds nothing would pass every check.
    expect(files.filter((f) => f.endsWith('.scss')).length).toBeGreaterThan(20);
    expect(files.filter((f) => f.endsWith('.html')).length).toBeGreaterThan(30);
  });

  it('every border-radius is 0, or 50% for a round dot or logo', () => {
    expect(roundedDeclarations(files)).toEqual([]);
  });

  it('Bootstrap emits no radius, and its radius variables are 0', () => {
    expect(readFileSync(join(SRC_DIR, '_adjust-bootstrap.scss'), 'utf8')).toMatch(/^\$enable-rounded: false;$/m);
    const styles = readFileSync(join(SRC_DIR, 'styles.scss'), 'utf8');
    for (const v of ['--bs-border-radius', '--bs-border-radius-sm', '--bs-border-radius-lg', '--bs-border-radius-pill']) {
      expect(styles).toMatch(new RegExp(`^\\s*${v}: 0;$`, 'm'));
    }
  });
});
