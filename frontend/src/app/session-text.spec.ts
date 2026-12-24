/**
 * The page signs one session text, the one of `buildCat21SessionMessage`,
 * and the backend takes both texts of the SDK. Which file may name which text
 * is written down here, so a new caller is a decision and no accident.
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

  const BOTH = ['buildCat21SessionMessage', 'buildCat21SessionMessageV1'];

  it('is the sign-in text in the page, and both where the backend reads them and where that is tested', () => {
    expect(Object.fromEntries(callers.map(({ file, names }) => [file, [...new Set(names)].sort()]))).toEqual({
      'frontend/src/app/shared/cat21-session.service.ts': ['buildCat21SessionMessage'],
      'frontend/e2e/regtest/cat21wallet-mint-regtest.e2e.spec.ts': ['buildCat21SessionMessage'],
      'frontend/e2e/regtest/orderbook-bids-regtest.e2e.spec.ts': BOTH,
      'backend/src/modules/shared/__fixtures__/regtest-orderbook.ts': ['buildCat21SessionMessage'],
      'backend/src/modules/shared/cat21-session.guard.ts': [...BOTH, 'readCat21SessionMessage', 'readCat21SessionMessageV1'],
      'backend/src/modules/shared/cat21-session.guard.spec.ts': BOTH,
    });
  });
});
