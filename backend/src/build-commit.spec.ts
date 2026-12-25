/**
 * @test-kind unit
 * Real:   readBuildCommit on real files, the "Prepare deploy artifact" step of the build workflow
 * Faked:  nothing
 * Proves: the workflow writes the short commit where the service reads it, and a checkout without that file reports none;
 *         it deploys from stage_prod only, with a deploy tool of a fixed version
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BUILD_COMMIT, BUILD_COMMIT_FILE, readBuildCommit } from './build-commit';

const WORKFLOW = join(__dirname, '../../.github/workflows/build-backend.yml');

describe('the commit a build was made from', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'build-commit-')); });
  afterEach(() => rmSync(dir, { recursive: true }));

  it('the build workflow writes it, and the service reads it', () => {
    const line = readFileSync(WORKFLOW, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l.includes(BUILD_COMMIT_FILE));
    expect(line).toHaveLength(1);
    execFileSync('mkdir', [join(dir, 'dist')]);
    execFileSync('bash', ['-c', line[0]!], { cwd: dir, env: { ...process.env, GITHUB_SHA: '34710fe3cabe58da370e4072e00387b6940b230b' } });
    expect(readBuildCommit(join(dir, 'dist'))).toBe('34710fe3');
  });

  it('a checkout has none', () => {
    expect(readBuildCommit(dir)).toBeNull();
    expect(BUILD_COMMIT).toBeNull();
  });
});

describe('the deploy job of the build workflow', () => {
  const job = readFileSync(WORKFLOW, 'utf8').split('\n  deploy:\n')[1]!;

  it('runs on stage_prod only: a run started by hand on another branch builds and deploys nothing', () => {
    expect(job.match(/^ {4}if: .*$/gm)).toEqual(["    if: github.ref == 'refs/heads/stage_prod'"]);
  });

  it('names the exact version of the deploy tool', () => {
    expect(job).toContain('.github/deploy-tool/node_modules/.bin/angular-cli-ghpages ');
    const { dependencies } = JSON.parse(readFileSync(join(__dirname, '../../.github/deploy-tool/package.json'), 'utf8')) as { dependencies: object };
    expect(dependencies).toEqual({ 'angular-cli-ghpages': '3.1.2' });
  });
});
