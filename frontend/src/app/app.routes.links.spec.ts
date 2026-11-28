/**
 * Every internal link the app renders or navigates to names a route that
 * exists. A SPA answers 200 for any path and the `**` route catches the rest,
 * so a link to a path without a route never fails loudly: it lands on the
 * start page. This reads the link targets straight from the sources
 * (`routerLink="/..."`, `[routerLink]="['/...'`, `navigate(['/...'`) and
 * checks each one against `routes`.
 *
 * Proves: a link to the bids table's Accept route that does not exist (the
 * accept page lives at /dashboard/trade/accept) is reported here.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { routes } from './app.routes';

// Jest runs from the frontend root (ESM, no __dirname).
const APP_DIR = join(process.cwd(), 'src', 'app');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(html|ts)$/.test(name) && !/\.spec\.ts$/.test(name) ? [path] : [];
  });
}

/** A route path as a test on a URL path without its leading slash (`cat/:catNumber` matches `cat/42`). */
const routePatterns = routes
  .map((r) => r.path)
  .filter((p): p is string => p !== undefined && p !== '**')
  .map((p) => ({ path: p, re: new RegExp(`^${p.split('/').map((s) => (s.startsWith(':') ? '[^/]+' : s)).join('/')}$`) }));

/** A full static target (`routerLink="/dashboard/mint"`) must match a route exactly. */
function staticTargetExists(target: string): boolean {
  const path = target.replace(/^\//, '').split(/[?#]/)[0]!;
  return routePatterns.some((r) => r.re.test(path));
}

/** An array target's first segment (`['/cat', n]`) must be a route or the head of one. */
function headTargetExists(head: string): boolean {
  const path = head.replace(/^\//, '');
  return routePatterns.some((r) => r.re.test(path) || r.path.startsWith(`${path}/`));
}

describe('internal links point at existing routes', () => {
  const files = sourceFiles(APP_DIR);
  const statics: { file: string; target: string }[] = [];
  const heads: { file: string; target: string }[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/routerLink="(\/[^"]*)"/g)) statics.push({ file, target: m[1]! });
    for (const m of text.matchAll(/\[routerLink\]="\[\s*'(\/[^']*)'/g)) heads.push({ file, target: m[1]! });
    for (const m of text.matchAll(/navigate\(\[\s*'(\/[^']*)'/g)) heads.push({ file, target: m[1]! });
  }

  it('finds the links it checks (the scan reads the sources)', () => {
    expect(statics.map((l) => l.target)).toContain('/dashboard/mint');
    expect(heads.map((l) => l.target)).toContain('/cat');
  });

  it('every routerLink="/..." matches a route', () => {
    const missing = statics.filter((l) => !staticTargetExists(l.target)).map((l) => `${l.target} in ${l.file.replace(APP_DIR, 'src/app')}`);
    expect(missing).toEqual([]);
  });

  it("every [routerLink]=\"['/...'\" and navigate(['/...' starts a route", () => {
    const missing = heads.filter((l) => !headTargetExists(l.target)).map((l) => `${l.target} in ${l.file.replace(APP_DIR, 'src/app')}`);
    expect(missing).toEqual([]);
  });
});
