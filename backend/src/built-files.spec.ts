/**
 * @test-kind unit
 * Real:   scripts/built-files.sh, git, bare repositories, both build workflows and the shell of one of their steps, the
 *         deploy tool's package files
 * Faked:  nothing
 * Proves: a commit that is not the head of its branch, a folder that is not the built one, and a branch that does not exist
 *         stop the deploy job before the step with the token; that job installs the deploy tool from a lockfile that names
 *         every package with its hash, and nothing else
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('built-files.sh', () => {
  let dir: string;
  let folder: string;
  let url: string;

  const put = (name: string, content: string) => {
    mkdirSync(join(folder, name, '..'), { recursive: true });
    writeFileSync(join(folder, name), content);
  };
  const run = (...args: string[]) => {
    const r = spawnSync('bash', [join(ROOT, 'scripts/built-files.sh'), ...args], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const digest = () => run('digest', folder).out.trim();
  const check = (expected: string, branch = 'stage_prod') => run('check', folder, expected, url, branch);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'built-files-'));
    const bare = join(dir, 'artifact.git');
    execFileSync('git', ['init', '--quiet', '--bare', bare]);
    execFileSync('git', ['-C', bare, 'fast-import', '--quiet'], { input: 'commit refs/heads/stage_prod\ncommitter x <x@example.org> 0 +0000\ndata 0\n' });
    url = `file://${bare}`;
  });
  afterAll(() => rmSync(dir, { recursive: true }));

  beforeEach(() => {
    folder = mkdtempSync(join(dir, 'dist-'));
    put('main.js', 'new');
    put('modules/.hidden', 'x');
  });

  it('the built folder, for a branch that exists, passes', () => {
    const built = digest();
    expect(built).toMatch(/^[0-9a-f]{64}$/);
    expect(check(built)).toEqual({ status: 0, out: expect.stringMatching(/^[0-9a-f]{40}\trefs\/heads\/stage_prod\n$/) });
  });

  it.each<[string, () => void]>([
    ['a changed file', () => put('main.js', 'other')],
    ['an added file', () => put('more.js', '')],
    ['a changed hidden file', () => put('modules/.hidden', 'y')],
    ['a missing file', () => rmSync(join(folder, 'main.js'))],
    ['a renamed file', () => { rmSync(join(folder, 'main.js')); put('main2.js', 'new'); }],
  ])('%s is refused', (_what, change) => {
    const built = digest();
    change();
    expect(check(built)).toEqual({ status: 1, out: expect.stringContaining('the folder is not the one that was built') });
  });

  it.each<[string, () => void, string]>([
    ['a symlink', () => symlinkSync('/etc/hosts', join(folder, 'hosts')), 'only files and folders can be deployed, not: ./hosts'],
    ['a .git', () => put('.git/config', ''), 'contains a .git'],
    ['no file at all', () => { rmSync(folder, { recursive: true }); mkdirSync(folder); }, 'is empty'],
    ['no folder', () => rmSync(folder, { recursive: true }), 'is no folder'],
  ])('%s has no digest and is refused, also when none is expected', (_what, change, message) => {
    change();
    expect(run('digest', folder)).toEqual({ status: 1, out: expect.stringContaining(message) });
    expect(check('')).toEqual({ status: 1, out: expect.stringContaining(message) });
  });

  it('a missing digest is refused', () => {
    expect(check('')).toEqual({ status: 1, out: expect.stringContaining('the folder is not the one that was built') });
  });

  it('a branch that does not exist is refused: the deploy tool would create it', () => {
    expect(check(digest(), 'stage_prdo')).toEqual({ status: 1, out: expect.stringContaining('cannot find the branch stage_prdo') });
  });
});

const deployJob = (file: string) => read(`.github/workflows/${file}`).split('\n  deploy:\n')[1]!;
/** The steps of a job, without the comment above the next one. */
const stepsOf = (job: string) => job.split(/^ {4}- /m).slice(1).map((step) => step.replace(/\n(\n| {4}#)[\s\S]*$/, '').trimEnd());

describe('the deploy job of', () => {
  it.each([
    ['build-backend.yml', 'cat21-backend-build', "github.ref == 'refs/heads/stage_prod'"],
    ['build-cat21-frontend.yml', 'cat21-frontend-build', "github.ref == 'refs/heads/stage_prod' || github.ref == 'refs/heads/stage_test'"],
  ])('%s checks its commit, installs the deploy tool, fetches and checks the files, and only then runs the one step with the token', (file, repo, condition) => {
    const [build] = read(`.github/workflows/${file}`).split('\n  deploy:\n');
    const deploy = deployJob(file);
    expect(build).not.toMatch(/GH_TOKEN|secrets\./);
    expect(deploy.match(/^ {4}if: (.*)$/m)?.[1]).toBe(condition);
    expect(deploy.match(/secrets\.\w+/g)).toEqual(['secrets.GH_TOKEN']);
    expect(deploy).not.toMatch(/cache|npx/);

    const steps = stepsOf(deploy);
    expect(steps.map((step) => step.split('\n')[0])).toEqual([
      expect.stringMatching(/^uses: actions\/checkout@/), 'name: Still the head of the branch', expect.stringMatching(/^uses: actions\/setup-node@/),
      'name: Install the deploy tool', 'name: Fetch the built files', 'name: Check that they are the files that were built',
      `name: Deploy to ordpool-space/${repo}`,
    ]);
    expect(steps[3]).toMatch(/working-directory: \.github\/deploy-tool\n +run: npm ci --ignore-scripts$/);
    expect(steps[5]).toMatch(new RegExp(`run: scripts/built-files\\.sh check built "\\$BUILT" https://github\\.com/ordpool-space/${repo}\\.git "\\$GITHUB_REF_NAME"$`));
    expect(steps[6]!.split('run: |\n')[1]!.split('\n').map((line) => line.trim().replace(/ \\$/, ''))).toEqual([
      '.github/deploy-tool/node_modules/.bin/angular-cli-ghpages',
      `--repo=https://github.com/ordpool-space/${repo}.git`, '--branch="$GITHUB_REF_NAME"', '--dir=built',
      '--name="The Buildbot"', '--email=noreply@haushoppe.art',
      // Without these two the tool adds files of its own: a 404.html that is a copy of the start page, and a .nojekyll.
      '--no-notfound', '--no-nojekyll',
    ]);
  });
});

describe.each(['build-backend.yml', 'build-cat21-frontend.yml'])('a deploy job of %s that is started again', (file) => {
  let dir: string;
  let bare: string;
  let clone: string;
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const commit = (branch: string, mark: string) => execFileSync('git', ['-C', bare, 'fast-import', '--quiet', '--force'], {
    input: `commit refs/heads/${branch}\ncommitter x <x@example.org> 0 +0000\ndata ${mark.length}\n${mark}\n`,
  });
  /** Runs the step's own shell in a checkout of `stage_test`, as the runner does. */
  const run = () => {
    const step = stepsOf(deployJob(file)).find((s) => s.startsWith('name: Still the head of the branch\n'))!;
    const r = spawnSync('bash', ['-c', step.split('run: |\n')[1]!], { cwd: clone, encoding: 'utf8', env: { ...process.env, GITHUB_REF_NAME: 'stage_test' } });
    return { status: r.status, out: r.stdout + r.stderr };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'still-the-head-'));
    bare = join(dir, 'source.git');
    clone = join(dir, 'clone');
    git('init', '--quiet', '--bare', bare);
    commit('stage_test', 'built');
    commit('stage_prod', 'another branch');
    git('clone', '--quiet', '--depth=1', '--branch', 'stage_test', `file://${bare}`, clone);
  });
  afterEach(() => rmSync(dir, { recursive: true }));

  it('goes on while its commit is the head of its own branch', () => {
    expect(run()).toEqual({ status: 0, out: '' });
  });

  it('stops when the branch has another head', () => {
    const built = git('-C', clone, 'rev-parse', 'HEAD');
    commit('stage_test', 'newer');
    const head = git('-C', bare, 'rev-parse', 'stage_test');
    expect(run()).toEqual({ status: 1, out: `::error::${built} is not the head of stage_test (${head}), not deployed\n` });
  });

  it('stops when the branch cannot be read', () => {
    git('-C', bare, 'update-ref', '-d', 'refs/heads/stage_test');
    expect(run()).toEqual({ status: 128, out: expect.stringContaining("couldn't find remote ref refs/heads/stage_test") });
  });
});

describe('the deploy tool', () => {
  const { packages: { '': own, ...locked } } = JSON.parse(read('.github/deploy-tool/package-lock.json')) as
    { packages: Record<string, { version: string; resolved?: string; integrity?: string; hasInstallScript?: boolean; dependencies?: object }> };

  it('is one package of an exact version', () => {
    const exact = { 'angular-cli-ghpages': expect.stringMatching(/^\d+\.\d+\.\d+$/) };
    expect(JSON.parse(read('.github/deploy-tool/package.json')).dependencies).toEqual(exact);
    expect(own!.dependencies).toEqual(exact);
  });

  it('has the address and the hash of every package in its lockfile, and none with an install script', () => {
    expect(Object.keys(locked)).toContain('node_modules/angular-cli-ghpages');
    const odd = Object.entries(locked).filter(([, p]) =>
      !p.resolved?.startsWith('https://registry.npmjs.org/') || !p.integrity?.startsWith('sha512-') || p.hasInstallScript);
    expect(odd.map(([path]) => path)).toEqual([]);
  });
});
