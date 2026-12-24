/**
 * @test-kind unit
 * Real:   scripts/deploy-artifact.sh, git, a bare repository behind git's own HTTP server program (git http-backend) on loopback
 * Faked:  nothing
 * Proves: the branch holds exactly the built folder, in one commit; what is not the built folder, a missing branch and a
 *         branch that moved are refused and change nothing; the token reaches the server with the push, and nothing else
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(__dirname, '../../scripts/deploy-artifact.sh');
const TOKEN = 'a-token-of-this-test';
const BASIC = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;

describe('deploy-artifact.sh', () => {
  let dir: string;
  let folder: string;
  let bare: string;
  let server: Server;
  let url: string;
  /** Every request, with the Authorization header it carried. */
  let requests: { path: string; auth: string | undefined }[];
  let beforePush: () => void;

  const git = (...args: string[]) => execFileSync('git', ['-C', bare, ...args], { encoding: 'utf8' }).trim();
  const head = () => git('rev-parse', 'stage_prod');
  const files = () => git('ls-tree', '-r', '--name-only', 'stage_prod').split('\n');
  const put = (name: string, content: string) => {
    mkdirSync(join(folder, name, '..'), { recursive: true });
    writeFileSync(join(folder, name), content);
  };
  /** A commit on the branch that did not come from the script. */
  const commitElsewhere = (content: string) => {
    const parent = git('for-each-ref', 'refs/heads/stage_prod') ? ['-p', head()] : [];
    const blob = execFileSync('git', ['-C', bare, 'hash-object', '-w', '--stdin'], { input: content, encoding: 'utf8' }).trim();
    const tree = execFileSync('git', ['-C', bare, 'mktree'], { input: `100644 blob ${blob}\told.txt\n`, encoding: 'utf8' }).trim();
    git('update-ref', 'refs/heads/stage_prod', git('-c', 'user.name=x', '-c', 'user.email=x@example.org', 'commit-tree', tree, '-m', content, ...parent));
  };

  function run(args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; out: string }> {
    return new Promise((resolve) => {
      const p = spawn('bash', [SCRIPT, ...args], {
        env: { ...process.env, GH_TOKEN: TOKEN, GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'abc', GITHUB_RUN_ID: '7', ...env },
      });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      p.on('close', (status) => resolve({ status, out }));
    });
  }
  const digest = async () => (await run(['digest', folder])).out.trim();
  const publish = async (branch = 'stage_prod', expected?: string, env?: Record<string, string>) =>
    run(['publish', url, branch, folder, expected ?? await digest()], env);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-artifact-'));
    folder = join(dir, 'dist');
    bare = join(dir, 'artifact.git');
    execFileSync('git', ['init', '--quiet', '--bare', bare]);
    git('config', 'http.receivepack', 'true');
    commitElsewhere('the build before');
    put('main.js', 'new');
    requests = [];
    beforePush = () => undefined;

    const program = join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');
    server = createServer((req, res) => {
      const { pathname, search } = new URL(req.url!, 'http://localhost');
      requests.push({ path: pathname + search, auth: req.headers.authorization });
      if (`${pathname}${search}`.includes('git-receive-pack') && req.headers.authorization !== BASIC) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="artifact"' }).end();
        return;
      }
      if (search.includes('git-receive-pack')) beforePush();
      const cgi = spawn(program, { env: {
        ...process.env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: pathname, QUERY_STRING: search.slice(1), REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_USER: 'buildbot', HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
        GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
      } });
      req.pipe(cgi.stdin);
      const chunks: Buffer[] = [];
      cgi.stdout.on('data', (c: Buffer) => chunks.push(c));
      cgi.on('close', () => {
        const all = Buffer.concat(chunks);
        const end = all.indexOf('\r\n\r\n');
        const headers = Object.fromEntries(all.subarray(0, end).toString().split('\r\n').map((l) => l.split(': ') as [string, string]));
        res.writeHead(Number(headers.Status?.slice(0, 3) ?? 200), headers).end(all.subarray(end + 4));
      });
    });
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/artifact.git`;
  });
  afterEach(async () => {
    await new Promise((closed) => server.close(closed));
    rmSync(dir, { recursive: true });
  });

  it('the branch holds the folder and nothing else, as one commit of the Buildbot on top of the one before', async () => {
    const before = head();
    put('.gitignore', '*.map\n');
    put('.gitattributes', '* text\n');
    put('modules/a.js.map', 'line\r\n');
    put('404.html', 'missing');
    const { status, out } = await publish();
    expect({ status, out }).toEqual({ status: 0, out: `deployed ${head()} to stage_prod\n` });
    expect(files()).toEqual(['.gitattributes', '.gitignore', '404.html', 'main.js', 'modules/a.js.map']);
    expect(execFileSync('git', ['-C', bare, 'show', 'stage_prod:modules/a.js.map'], { encoding: 'utf8' })).toBe('line\r\n');
    expect(git('rev-parse', 'stage_prod^')).toBe(before);
    expect(git('log', '-1', '--format=%an <%ae>%n%B', 'stage_prod')).toBe([
      'The Buildbot <noreply@haushoppe.art>',
      'Auto-generated commit',
      '',
      'Triggered by commit: https://github.com/o/r/commit/abc',
      'GitHub Actions build: https://github.com/o/r/actions/runs/7',
    ].join('\n'));
  });

  it('the token goes to the server with the push, not with the clone, and is in no output', async () => {
    const { status, out } = await publish('stage_prod', undefined, { GIT_TRACE: '1', GIT_CURL_VERBOSE: '1' });
    expect(status).toBe(0);
    const carried = requests.filter((r) => r.auth !== undefined);
    expect(carried.length).toBeGreaterThan(0);
    expect(carried.filter((r) => !r.path.includes('git-receive-pack') || r.auth !== BASIC)).toEqual([]);
    expect(requests.some((r) => r.path.includes('git-upload-pack'))).toBe(true);
    expect(out).toContain('git-receive-pack');
    expect([TOKEN, BASIC.slice(6)].filter((secret) => out.includes(secret))).toEqual([]);
  });

  it('the same content again makes no commit', async () => {
    expect((await publish()).status).toBe(0);
    const deployed = head();
    expect(await publish()).toEqual({ status: 0, out: 'stage_prod has this content already, nothing to deploy\n' });
    expect(head()).toBe(deployed);
  });

  it.each<[string, () => Promise<{ status: number | null; out: string }>, string]>([
    ['a wrong token', () => publish('stage_prod', undefined, { GH_TOKEN: 'another' }), 'the push to stage_prod was refused'],
    ['no token', () => publish('stage_prod', undefined, { GH_TOKEN: '' }), 'the push to stage_prod was refused'],
    ['a branch that does not exist', () => publish('stage_prdo'), 'cannot read the branch stage_prdo'],
    ['a changed file', async () => { const built = await digest(); put('main.js', 'other'); return publish('stage_prod', built); }, 'the folder is not the one that was built'],
    ['an added file', async () => { const built = await digest(); put('more.js', ''); return publish('stage_prod', built); }, 'the folder is not the one that was built'],
    ['a renamed file', async () => { const built = await digest(); rmSync(join(folder, 'main.js')); put('main2.js', 'new'); return publish('stage_prod', built); }, 'the folder is not the one that was built'],
    ['no digest', () => publish('stage_prod', ''), 'the folder is not the one that was built'],
    ['a symlink', () => { symlinkSync('/etc/hosts', join(folder, 'hosts')); return publish('stage_prod', 'x'); }, 'only files and folders can be deployed, not: ./hosts'],
    ['a .git in the folder', () => { put('.git/config', ''); return publish('stage_prod', 'x'); }, 'contains a .git'],
    ['an empty folder', () => { rmSync(join(folder, 'main.js')); return publish('stage_prod', 'x'); }, 'is empty'],
    ['a missing folder', () => { rmSync(folder, { recursive: true }); return publish('stage_prod', 'x'); }, 'is no folder'],
  ])('%s: refused, and the branch stays as it is', async (_what, attempt, message) => {
    const before = head();
    const { status, out } = await attempt();
    expect(status).not.toBe(0);
    expect(out).toContain(message);
    expect(head()).toBe(before);
    expect(git('for-each-ref', '--format=%(refname:short)')).toBe('stage_prod');
  });

  it('a branch that moved since it was read is not overwritten', async () => {
    let moved = '';
    beforePush = () => { if (!moved) { commitElsewhere('a deploy in between'); moved = head(); } };
    const { status, out } = await publish();
    expect(status).not.toBe(0);
    expect(out).toContain('the push to stage_prod was refused');
    expect(moved).not.toBe('');
    expect(head()).toBe(moved);
  });
});

describe('the two build workflows', () => {
  it.each([
    ['build-backend.yml', 'cat21-backend-build', "github.ref == 'refs/heads/stage_prod'"],
    ['build-cat21-frontend.yml', 'cat21-frontend-build', "github.ref == 'refs/heads/stage_prod' || github.ref == 'refs/heads/stage_test'"],
  ])('%s deploys in a job of its own that installs nothing, and only its last step has the deploy token', (file, repo, condition) => {
    const workflow = readFileSync(join(__dirname, '../../.github/workflows', file), 'utf8');
    const [build, deploy] = workflow.split('\n  deploy:\n');
    expect(build).not.toMatch(/GH_TOKEN|secrets\./);
    expect(deploy!.match(/^ {4}if: (.*)$/m)?.[1]).toBe(condition);
    expect(deploy).not.toMatch(/\b(npm|npx|node|cache)\b/);
    expect(deploy!.match(/uses: \S+/g)).toEqual([expect.stringMatching(/^uses: actions\/checkout@[0-9a-f]{40}$/)]);
    expect(deploy!.match(/secrets\.\w+/g)).toEqual(['secrets.GH_TOKEN']);
    expect(deploy!.split('- name: ').pop()).toContain('secrets.GH_TOKEN');
    expect(deploy).toContain(`publish https://github.com/ordpool-space/${repo}.git "$GITHUB_REF_NAME"`);
  });
});
