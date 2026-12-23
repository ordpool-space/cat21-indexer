/**
 * Page, backend, browser tests and scripts sign and check one session text,
 * the one of `buildCat21SessionMessageV1`. A single caller with another text
 * would open sessions that the backend refuses.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const REPO = join(process.cwd(), '..');
const SKIP = new Set(['node_modules', 'dist', '.angular', '.git', 'coverage', 'test-results']);

function codeFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => !SKIP.has(name)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return codeFiles(path);
    return /\.([cm]?[jt]s|sh|ya?ml)$/.test(name) ? [path] : [];
  });
}

describe('the session text', () => {
  const callers = ['frontend/src', 'frontend/e2e', 'backend', 'scripts', '.github']
    .flatMap((dir) => codeFiles(join(REPO, dir)))
    .map((path) => ({ file: relative(REPO, path), names: readFileSync(path, 'utf8').match(/(build|read)Cat21SessionMessage\w*/g) ?? [] }))
    .filter(({ file, names }) => names.length > 0 && file !== join('frontend', 'src', 'app', 'session-text.spec.ts'));

  it('is built by the same function in the page, the backend and the browser tests', () => {
    expect(callers.map((c) => c.file)).toEqual(expect.arrayContaining([
      'frontend/src/app/shared/cat21-session.service.ts',
      'backend/src/modules/shared/cat21-session.guard.ts',
      'frontend/e2e/regtest/orderbook-bids-regtest.e2e.spec.ts',
    ]));
    const others = callers.flatMap(({ file, names }) => names.filter((n) => !n.endsWith('V1')).map((n) => `${file}: ${n}`));
    expect(others).toEqual([]);
  });
});
