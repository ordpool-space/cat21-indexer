/**
 * A missing file on cat21.space is a 404, and every page is a 200.
 *
 * Cloudflare Pages answers with 404.html what is neither a file nor a line in
 * `_redirects`. The list there is compared with the Angular routes, and the
 * script that prepares the deployed artifact runs here as the build runs it,
 * on small folders on disk.
 *
 * Not proved here: how Pages itself applies the lines.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { routes } from './app.routes';

// Jest runs from the frontend root (ESM, no __dirname).
const ROOT = process.cwd();
const REDIRECTS = readFileSync(join(ROOT, 'public', '_redirects'), 'utf8');
const NOT_FOUND = readFileSync(join(ROOT, 'public', '404.html'), 'utf8');
const lines = REDIRECTS.split('\n').filter((l) => l && !l.startsWith('#'));

describe('_redirects names the pages of the app', () => {
  it('each route has its line without and with a slash at the end, and nothing else is listed', () => {
    const paths = routes.map((r) => r.path).filter((p) => p !== '' && p !== '**');
    expect(paths).toContain('dashboard/trade/accept');
    expect([...lines].sort()).toEqual(paths.flatMap((p) => [`/${p} / 200`, `/${p}/ / 200`]).sort());
  });

  it('the lines without a placeholder come first', () => {
    const firstWithPlaceholder = lines.findIndex((l) => l.includes(':'));
    expect(lines.slice(firstWithPlaceholder).filter((l) => !l.includes(':'))).toEqual([]);
  });
});

describe('the deployed artifact', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pages-artifact-')); });
  afterEach(() => { rmSync(dir, { recursive: true }); });

  function folder(name: string, files: Record<string, string>): string {
    const path = join(dir, name);
    mkdirSync(join(path, 'fonts'), { recursive: true });
    Object.entries(files).forEach(([file, text]) => writeFileSync(join(path, file), text));
    return path;
  }
  /** A build as Angular writes it: one script per hash, one that stays the same, and files with fixed names. */
  const build = (name: string, hash: string): string => folder(name, {
    'index.html': name, 'robots.txt': name, 'logo.svg': name, 'fonts/pixel.woff2': name,
    [`main-${hash}.js`]: name, [`styles-${hash}.css`]: name, 'polyfills-PZSJNBYU.js': 'same',
    '404.html': NOT_FOUND, '_redirects': REDIRECTS,
  });
  function run(...args: string[]): { status: number | null; out: string; err: string } {
    const r = spawnSync(process.execPath, [join(ROOT, 'pages-artifact.mjs'), ...args], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout, err: r.stderr };
  }
  const scripts = (path: string): string[] => readdirSync(path).filter((f) => /\.(js|css)$/.test(f)).sort();

  it('carries the scripts and styles of the build before it, and of no earlier one', () => {
    const [first, second, third] = [build('first', 'AAAAAAAA'), build('second', 'BBBBBBBB'), build('third', 'CCCCCCCC')];
    expect(run('carry-over', second, first).status).toBe(0);
    expect(scripts(second)).toEqual(['main-AAAAAAAA.js', 'main-BBBBBBBB.js', 'polyfills-PZSJNBYU.js', 'styles-AAAAAAAA.css', 'styles-BBBBBBBB.css']);
    expect(run('carry-over', third, second).status).toBe(0);
    expect(scripts(third)).toEqual(['main-BBBBBBBB.js', 'main-CCCCCCCC.js', 'polyfills-PZSJNBYU.js', 'styles-BBBBBBBB.css', 'styles-CCCCCCCC.css']);
    expect(readFileSync(join(third, 'main-BBBBBBBB.js'), 'utf8')).toBe('second');
  });

  it('takes no file with a fixed name from the build before it', () => {
    const before = build('before', 'AAAAAAAA');
    writeFileSync(join(before, 'left-behind.js'), 'before');
    const now = build('now', 'BBBBBBBB');
    expect(run('carry-over', now, before).status).toBe(0);
    expect(['index.html', 'robots.txt', 'logo.svg', 'fonts/pixel.woff2'].map((f) => readFileSync(join(now, f), 'utf8'))).toEqual(['now', 'now', 'now', 'now']);
    expect(scripts(now)).toEqual(['main-AAAAAAAA.js', 'main-BBBBBBBB.js', 'polyfills-PZSJNBYU.js', 'styles-AAAAAAAA.css', 'styles-BBBBBBBB.css']);
  });

  it('from an empty folder (DROP_PREVIOUS_BUILD) it carries nothing, and lists its own files for the next build', () => {
    const now = build('now', 'BBBBBBBB');
    expect(run('carry-over', now, folder('empty', {})).out).toContain('carried over: none');
    expect(scripts(now)).toEqual(['main-BBBBBBBB.js', 'polyfills-PZSJNBYU.js', 'styles-BBBBBBBB.css']);
    expect(readFileSync(join(now, 'build-files.txt'), 'utf8')).toBe('main-BBBBBBBB.js\npolyfills-PZSJNBYU.js\nstyles-BBBBBBBB.css\n');
  });

  it('a build whose scripts have no hash in their name is refused', () => {
    const r = run('carry-over', folder('unhashed', { 'main.js': '' }), build('before', 'AAAAAAAA'));
    expect(r.status).toBe(1);
    expect(r.err).toContain('no script or style with a hash');
  });

  it('verify passes with the shipped 404 page and list', () => {
    const r = run('verify', build('now', 'BBBBBBBB'));
    expect({ status: r.status, err: r.err }).toEqual({ status: 0, err: '' });
  });

  it.each([
    ['without a 404 page', (b: string) => rmSync(join(b, '404.html')), '404.html is missing'],
    ['when the 404 page is the app', (b: string) => writeFileSync(join(b, '404.html'), '<script src="main.js"></script>'), '404.html loads the app'],
    ['when a line hides a file', (b: string) => writeFileSync(join(b, '_redirects'), '/fonts/:name / 200\n'), 'the line for /fonts/:name hides the file /fonts/pixel.woff2'],
    ['when a line takes every address', (b: string) => writeFileSync(join(b, '_redirects'), '/* / 200\n'), 'hides the file /main-BBBBBBBB.js'],
  ])('verify fails %s', (_case, spoil, message) => {
    const now = build('now', 'BBBBBBBB');
    spoil(now);
    const r = run('verify', now);
    expect(r.status).toBe(1);
    expect(r.err).toContain(message);
  });

  it('the build workflow carries over and verifies before it deploys, and deploys from the two stage branches only', () => {
    const workflow = readFileSync(join(ROOT, '..', '.github', 'workflows', 'build-cat21-frontend.yml'), 'utf8');
    const at = [
      'cp -R functions dist/browser/functions',
      'DROP_PREVIOUS_BUILD: ${{ vars.DROP_PREVIOUS_BUILD }}',
      'run: |\n        previous=',
      'node pages-artifact.mjs carry-over dist/browser "$previous"',
      'node pages-artifact.mjs verify dist/browser',
      'built-files.sh digest dist/browser',
      'path: frontend/dist/browser\n',
      "if: github.ref == 'refs/heads/stage_prod' || github.ref == 'refs/heads/stage_test'\n",
      '.bin/angular-cli-ghpages \\\n',
      '--branch="$GITHUB_REF_NAME"',
      '--dir=built',
      // Without it the deploy tool writes a 404.html of its own: a copy of the start page.
      '--no-notfound',
    ].map((s) => workflow.indexOf(s));
    expect(at.filter((i) => i < 0)).toEqual([]);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });
});
