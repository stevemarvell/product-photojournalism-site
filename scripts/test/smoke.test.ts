import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { apps, loadProject, type Project } from '../project.mjs';
import { branchAlias, buildIsEquivalent, bypass } from '../deploy/vercel/smoke.mjs';
import { parse as parseYaml } from 'yaml';

const BYPASS_HEADER = bypass.header;
const BYPASS_SECRET_ENV = bypass.secretEnv;
import { GATE_ATTEMPTS, appUrls, bypassHeaders, httpFetchJson, missingSecretProblem, isDevelopPush, developProject, branchOfRef, notProductionBranch, gateForEvent, isCommitSha, runGit, smoke, waitForCommit, type FetchJson, type Git } from '../smoke.mjs';

const project = (): Project => ({
  name: 'thing',
  apps: {
    back: {
      path: 'apps/back',
      toolchain: 'python',
      reads: ['apps/back'],
      deploy: { provider: 'vercel', team: 't', project: 'thing-back', url: 'https://back.example', commitEndpoint: '/health' },
      smoke: 'apps/back/smoke.sh',
    },
    front: {
      path: 'apps/front',
      toolchain: 'node',
      reads: ['apps/front'],
      deploy: { provider: 'vercel', team: 't', project: 'thing-front', url: 'https://front.example', commitEndpoint: '/version.json' },
    },
    tool: { path: 'apps/tool', toolchain: 'python', reads: ['apps/tool'] },
  },
});

// Each URL answers from a queue of commits; the last one repeats.
function server(answers: Record<string, (string | Error)[]>) {
  const asked: string[] = [];
  const fetchJson: FetchJson = async (url) => {
    asked.push(url);
    const queue = answers[url] ?? [new Error('404')];
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (next instanceof Error) throw next;
    return { commit: next };
  };
  return { fetchJson, asked };
}

const noSleep = async () => {};
const quiet = () => {};
const gitSays = (status: number): Git => () => ({ status, stdout: '' });
const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

describe('appUrls', () => {
  it('names each deployed app upper-cased, and leaves undeployed ones out', () => {
    expect(appUrls(project())).toEqual({ BACK: 'https://back.example', FRONT: 'https://front.example' });
  });
});

describe('waitForCommit', () => {
  const base = { project: project(), name: 'back', sha: NEW, sleep: noSleep, log: quiet };

  it('passes when the app reports this commit', async () => {
    const { fetchJson } = server({ 'https://back.example/health': [NEW] });
    expect((await waitForCommit({ ...base, fetchJson, git: gitSays(1) })).ok).toBe(true);
  });

  it('passes a skipped build: an older commit whose inputs git says match', async () => {
    const calls: string[][] = [];
    const git: Git = (args) => {
      calls.push(args);
      return { status: 0, stdout: '' };
    };
    const { fetchJson } = server({ 'https://back.example/health': [OLD] });
    const result = await waitForCommit({ ...base, fetchJson, git });
    expect(result.ok).toBe(true);
    expect(result.reason).toMatch(/skipped/);
    // Asked with the ignore step's own pathspecs, so the two cannot disagree.
    expect(calls[0]!.slice(0, 6)).toEqual(['diff', '--quiet', '--end-of-options', OLD, NEW, '--']);
    expect(calls[0]).toContain('apps/back');
  });

  it('waits through a stale build and a cold start until the new one appears', async () => {
    const { fetchJson, asked } = server({ 'https://back.example/health': [OLD, new Error('502'), NEW] });
    const result = await waitForCommit({ ...base, fetchJson, git: gitSays(1) });
    expect(result.ok).toBe(true);
    expect(asked).toHaveLength(3);
  });

  it('fails at the ceiling rather than waiting forever', async () => {
    const { fetchJson, asked } = server({ 'https://back.example/health': [OLD] });
    const result = await waitForCommit({ ...base, fetchJson, git: gitSays(1), attempts: 3 });
    expect(result.ok).toBe(false);
    expect(asked).toHaveLength(3);
    expect(result.reason).toMatch(/serving an older build/);
  });

  it('declares a ceiling of forty attempts', () => {
    expect(GATE_ATTEMPTS).toBe(40);
  });
});

describe('smoke', () => {
  const answers = () => ({ 'https://back.example/health': [NEW], 'https://front.example/version.json': [NEW] });

  it('gates every deployed app and runs the checks each one owns, with every URL', async () => {
    const ran: [string, Record<string, string>][] = [];
    const { fetchJson, asked } = server(answers());
    const result = await smoke({
      project: project(),
      sha: NEW,
      fetchJson,
      git: gitSays(1),
      sleep: noSleep,
      run: (script, urls) => (ran.push([script, urls]), 0),
      log: quiet,
    });
    expect(result.ok).toBe(true);
    expect(asked).toEqual(['https://back.example/health', 'https://front.example/version.json']);
    expect(ran).toEqual([['apps/back/smoke.sh', { BACK: 'https://back.example', FRONT: 'https://front.example' }]]);
  });

  it("stops at the first failure: a failing app's checks end the run", async () => {
    const { fetchJson, asked } = server(answers());
    const result = await smoke({
      project: project(),
      sha: NEW,
      fetchJson,
      git: gitSays(1),
      sleep: noSleep,
      run: () => 1,
      log: quiet,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/apps\/back\/smoke\.sh failed/);
    expect(asked).toEqual(['https://back.example/health']);
  });

  it('does not run an app whose gate failed', async () => {
    let ran = 0;
    const { fetchJson } = server({ 'https://back.example/health': [OLD] });
    const result = await smoke({
      project: project(),
      sha: NEW,
      fetchJson,
      git: gitSays(1),
      sleep: noSleep,
      run: () => (ran++, 0),
      log: quiet,
    });
    expect(result.ok).toBe(false);
    expect(ran).toBe(0);
  });

  it('refuses to run without a commit to check', async () => {
    const { fetchJson } = server(answers());
    const result = await smoke({ project: project(), sha: undefined, fetchJson, git: gitSays(0), sleep: noSleep, run: () => 0, log: quiet });
    expect(result.ok).toBe(false);
  });

  it('passes with nothing deployed, with or without a commit, asking nobody anything', async () => {
    // An engine-only product has no apps at all; an undeployed app has no deploy block. Neither has anything to wait for.
    const engineOnly: Project = { name: 'thing', engine: { commit: 'a'.repeat(40) }, apps: {} };
    const undeployed: Project = { name: 'thing', apps: { tool: project().apps.tool! } };
    for (const p of [engineOnly, undeployed]) {
      for (const [sha, gate] of [[undefined, true], [NEW, true], [undefined, false]] as const) {
        const { fetchJson, asked } = server({});
        const result = await smoke({ project: p, sha, gate, fetchJson, git: gitSays(1), sleep: noSleep, run: () => 1, log: quiet });
        expect(result, `${sha} ${gate}`).toEqual({ ok: true, reason: 'nothing is deployed (no app has a deploy block): nothing to check' });
        expect(asked).toEqual([]);
      }
    }
  });

  it('still refuses to gate a deployed app without a commit, though nothing-deployed no longer does', async () => {
    const { fetchJson, asked } = server(answers());
    const result = await smoke({ project: project(), sha: undefined, gate: true, fetchJson, git: gitSays(0), sleep: noSleep, run: () => 0, log: quiet });
    expect(result).toEqual({ ok: false, reason: 'no commit to check: GITHUB_SHA is not set' });
    expect(asked).toEqual([]);
  });

  it('skips the freshness gate when gate is false, checking whatever is currently deployed', async () => {
    const ran: [string, Record<string, string>][] = [];
    // The old commit would fail waitForCommit's gate; gate: false never calls it.
    const { fetchJson, asked } = server({ 'https://back.example/health': [OLD], 'https://front.example/version.json': [OLD] });
    const result = await smoke({
      project: project(),
      sha: undefined,
      gate: false,
      fetchJson,
      git: gitSays(1),
      sleep: noSleep,
      run: (script, urls) => (ran.push([script, urls]), 0),
      log: quiet,
    });
    expect(result.ok).toBe(true);
    expect(result.reason).toMatch(/freshness gate skipped/);
    expect(asked).toEqual(['https://back.example/health', 'https://front.example/version.json']);
    expect(ran).toEqual([['apps/back/smoke.sh', { BACK: 'https://back.example', FRONT: 'https://front.example' }]]);
  });

  it('fails an app whose commit endpoint reports nothing, even with gate: false', async () => {
    const { fetchJson } = server({ 'https://front.example/version.json': [NEW] }); // back answers nothing
    const result = await smoke({
      project: project(),
      sha: undefined,
      gate: false,
      fetchJson,
      git: gitSays(1),
      sleep: noSleep,
      run: () => 0,
      log: quiet,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/back is unreachable/);
  });
});

describe('a deployment behind Vercel Authentication', () => {
  const SECRET = 'sekrit-value-123';
  const protectedProject = (): Project => {
    const p = project();
    p.apps.back!.deploy!.protected = true;
    return p;
  };
  const answers = () => ({ 'https://back.example/health': [NEW], 'https://front.example/version.json': [NEW] });

  // A fetchJson that behaves like a protected deployment: no header, no answer.
  function guarded(secret: string) {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchJson: FetchJson = async (url, headers = {}) => {
      seen.push({ url, headers });
      if (url.startsWith('https://back.example') && headers[BYPASS_HEADER] !== secret) throw new Error('401');
      return { commit: NEW };
    };
    return { fetchJson, seen };
  }

  it('sends the bypass header on the commit wait and hands the secret to the app checks, and only for the protected app', async () => {
    const { fetchJson, seen } = guarded(SECRET);
    const ran: [string, Record<string, string>][] = [];
    const logged: string[] = [];
    const result = await smoke({
      project: protectedProject(),
      sha: NEW,
      fetchJson,
      git: gitSays(1),
      sleep: noSleep,
      run: (script, _urls, extraEnv) => (ran.push([script, extraEnv ?? {}]), 0),
      log: (line) => logged.push(line),
      env: { [BYPASS_SECRET_ENV]: SECRET },
    });
    expect(result.ok).toBe(true);
    expect(seen).toEqual([
      { url: 'https://back.example/health', headers: { [BYPASS_HEADER]: SECRET } },
      { url: 'https://front.example/version.json', headers: {} },
    ]);
    expect(ran).toEqual([['apps/back/smoke.sh', { [BYPASS_SECRET_ENV]: SECRET }]]);
    expect([...logged, result.reason].join('\n')).not.toContain(SECRET);
  });

  it('sends the header on a run with no gate too', async () => {
    const { fetchJson, seen } = guarded(SECRET);
    const result = await smoke({ project: protectedProject(), sha: '', gate: false, fetchJson, git: gitSays(1), sleep: noSleep, run: () => 0, log: quiet, env: { [BYPASS_SECRET_ENV]: SECRET } });
    expect(result.ok).toBe(true);
    expect(seen[0]).toEqual({ url: 'https://back.example/health', headers: { [BYPASS_HEADER]: SECRET } });
  });

  it('fails before any request, naming the secret and the human step, when the secret is missing', async () => {
    const { fetchJson, asked } = server(answers());
    let ran = 0;
    for (const secret of [undefined, '']) {
      const result = await smoke({ project: protectedProject(), sha: NEW, fetchJson, git: gitSays(1), sleep: noSleep, run: () => (ran++, 0), log: quiet, env: { [BYPASS_SECRET_ENV]: secret } });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('VERCEL_AUTOMATION_BYPASS_SECRET');
      expect(result.reason).toContain('back');
      expect(result.reason).toMatch(/Protection Bypass for Automation/);
      expect(result.reason).toMatch(/repository secret/);
    }
    expect(asked).toEqual([]);
    expect(ran).toBe(0);
  });

  it('fails the same way with no gate (a scheduled or manual run)', async () => {
    const { fetchJson, asked } = server(answers());
    const result = await smoke({ project: protectedProject(), sha: '', gate: false, fetchJson, git: gitSays(1), sleep: noSleep, run: () => 0, log: quiet });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('VERCEL_AUTOMATION_BYPASS_SECRET');
    expect(asked).toEqual([]);
  });

  it('with the wrong secret the deployment turns the gate away: it fails at the ceiling instead of passing', async () => {
    const { fetchJson } = guarded(SECRET);
    const result = await waitForCommit({ project: protectedProject(), name: 'back', sha: NEW, fetchJson, git: gitSays(1), sleep: noSleep, log: quiet, attempts: 2, headers: bypassHeaders(protectedProject().apps.back!, { [BYPASS_SECRET_ENV]: 'wrong' }) });
    expect(result.ok).toBe(false);
  });

  it('leaves a public deployment as it was: no header, no secret to the checks, even if the secret is set', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const publicProject = project();
    const ran: Record<string, string>[] = [];
    const result = await smoke({
      project: publicProject,
      sha: NEW,
      fetchJson: async (url, headers) => (seen.push({ url, headers: headers ?? {} }), { commit: NEW }),
      git: gitSays(1),
      sleep: noSleep,
      run: (_script, _urls, extraEnv) => (ran.push(extraEnv ?? {}), 0),
      log: quiet,
      env: { [BYPASS_SECRET_ENV]: SECRET },
    });
    expect(result.ok).toBe(true);
    expect(seen.every((s) => Object.keys(s.headers).length === 0)).toBe(true);
    expect(ran).toEqual([{}]);
  });

  it('passes a public deployment with no secret at all', async () => {
    const { fetchJson } = server(answers());
    const result = await smoke({ project: project(), sha: NEW, fetchJson, git: gitSays(1), sleep: noSleep, run: () => 0, log: quiet });
    expect(result.ok).toBe(true);
    expect(missingSecretProblem(project(), {})).toBeNull();
  });

  it('keeps the protected flag on a develop alias project', () => {
    expect(developProject({ ...protectedProject(), productionBranch: 'main' }).apps.back!.deploy!.protected).toBe(true);
  });

  // Timeout: spawns node; 30 s.
  it('as a process, a protected app with no secret exits 1 with the message and makes no request', { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smoke-protected-'));
    try {
      const file = join(dir, 'project.json');
      writeFileSync(file, JSON.stringify(protectedProject()));
      const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
      const env = { ...process.env };
      delete env[BYPASS_SECRET_ENV];
      const result = await new Promise<{ code: number; out: string }>((done) =>
        execFile(
          'node',
          ['scripts/smoke.mjs'],
          { cwd: root, env: { ...env, SMOKE_PROJECT_JSON: file, GITHUB_REF: 'refs/heads/develop', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: '' } },
          (error, stdout) => done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: stdout }),
        ),
      );
      expect(result.code).toBe(1);
      expect(result.out).toContain('VERCEL_AUTOMATION_BYPASS_SECRET');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the workflow maps the repository secret on the smoke.mjs step only, not the job or any other step', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const workflow = parseYaml(readFileSync(join(root, '.github/workflows/smoke.yml'), 'utf8')) as {
      env?: Record<string, string>;
      jobs: Record<string, { env?: Record<string, string>; steps: { run?: string; env?: Record<string, string> }[] }>;
    };
    expect(workflow.env?.[BYPASS_SECRET_ENV]).toBeUndefined();
    const job = workflow.jobs.smoke!;
    expect(job.env?.[BYPASS_SECRET_ENV]).toBeUndefined();
    const holders = job.steps.filter((step) => step.env?.[BYPASS_SECRET_ENV] !== undefined);
    expect(holders.map((step) => step.run)).toEqual(['node scripts/smoke.mjs']);
    expect(holders[0]!.env![BYPASS_SECRET_ENV]).toBe('${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}');
  });

  describe('redirects', () => {
    const open: Server[] = [];
    afterEach(() => {
      for (const server of open.splice(0)) server.close();
    });
    const listen = async (handler: Parameters<typeof createServer>[1]) => {
      const server = createServer(handler);
      open.push(server);
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };

    it('does not forward the bypass header to the origin a protected deployment redirects to', async () => {
      const seenElsewhere: (string | string[] | undefined)[] = [];
      const elsewhere = await listen((req, res) => {
        seenElsewhere.push(req.headers[BYPASS_HEADER]);
        res.end('{"commit":"x"}');
      });
      const origin = await listen((_req, res) => res.writeHead(302, { location: `${elsewhere}/health` }).end());
      await expect(httpFetchJson()(`${origin}/health`, { [BYPASS_HEADER]: 'sekrit-value-123' })).rejects.toThrow(/redirect not followed/);
      expect(seenElsewhere).toEqual([]);
    });

    it('still follows a redirect for a request carrying no bypass header', async () => {
      const elsewhere = await listen((_req, res) => res.end('{"commit":"x"}'));
      const origin = await listen((_req, res) => res.writeHead(302, { location: `${elsewhere}/health` }).end());
      await expect(httpFetchJson()(`${origin}/health`)).resolves.toEqual({ commit: 'x' });
    });
  });

  // Runs scripts/smoke.mjs for real, its fetch stubbed (a project.json deploy.url must be https) and its smoke
  // script printing the variable, so what the script's environment holds is observed and not computed.
  describe('the secret in the environment of the app checks, as a process', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const dirs: string[] = [];
    afterEach(() => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    const runWith = (isProtected: boolean) =>
      new Promise<{ code: number; out: string }>((done) => {
        // Inside the repository: project.json only accepts relative paths that stay in it. Removed afterwards.
        const dir = mkdtempSync(join(root, 'smoke-env-'));
        dirs.push(dir);
        const rel = relative(root, dir);
        mkdirSync(join(dir, 'svc'));
        writeFileSync(join(dir, 'svc', 'check.sh'), `echo "SECRET=[$(printenv ${BYPASS_SECRET_ENV})]"\n`);
        writeFileSync(join(dir, 'stub.mjs'), `globalThis.fetch = async () => new Response(JSON.stringify({ commit: '${'a'.repeat(40)}' }));\n`);
        const manifest = {
          name: 'thing',
          apps: {
            svc: {
              path: `${rel}/svc`,
              toolchain: 'python',
              reads: [`${rel}/svc`],
              deploy: { provider: 'vercel', team: 't', project: 'p', url: 'https://svc.example', commitEndpoint: '/health', ...(isProtected ? { protected: true } : {}) },
              smoke: `${rel}/svc/check.sh`,
            },
          },
        };
        writeFileSync(join(dir, 'project.json'), JSON.stringify(manifest));
        execFile(
          'node',
          ['--import', pathToFileURL(join(dir, 'stub.mjs')).href, 'scripts/smoke.mjs'],
          { cwd: root, env: { ...process.env, [BYPASS_SECRET_ENV]: 'sekrit-value-123', SMOKE_PROJECT_JSON: join(dir, 'project.json'), GITHUB_REF: 'refs/heads/develop', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: '' } },
          (error, stdout, stderr) => done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
        );
      });

    // Timeout: spawns node and bash; 30 s.
    it('a public app\'s script does not see the secret, though the job has it', { timeout: 30_000 }, async () => {
      const result = await runWith(false);
      expect(result.code).toBe(0);
      expect(result.out).toContain('SECRET=[]');
      expect(result.out).not.toContain('sekrit-value-123');
    });

    // Timeout: spawns node and bash; 30 s.
    it('a protected app\'s script gets it', { timeout: 30_000 }, async () => {
      const result = await runWith(true);
      expect(result.code).toBe(0);
      expect(result.out).toContain('SECRET=[sekrit-value-123]');
    });
  });
});

describe('gateForEvent', () => {
  it('gates every trigger except an explicit schedule or manual dispatch', () => {
    expect(gateForEvent('push')).toBe(true);
    expect(gateForEvent(undefined)).toBe(true);
    expect(gateForEvent('pull_request')).toBe(true);
    expect(gateForEvent('schedule')).toBe(false);
    expect(gateForEvent('workflow_dispatch')).toBe(false);
  });
});

describe("each app's smoke script", () => {
  // The checks are written for a step shell of `bash -e`. Under
  // pipefail, `printf "$page" | grep -q …` fails on a match — grep exits
  // early and printf dies of SIGPIPE — so every retry read "not yet" until the
  // ceiling. Linux delivers that SIGPIPE and Git Bash on Windows does not, so
  // a local run cannot catch it; this does, on every platform.
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

  it('runs with the step shell\'s options: set -e, never pipefail', () => {
    // Every app's own smoke script, deployed or not: `verify` keeps an
    // undeployed app's checks around so deploy:add has something to run.
    const scripts = apps(loadProject()).flatMap(([, app]) => (app.smoke ? [app.smoke] : []));
    // An engine-only product has no app and so no script; every other project must have found one.
    if (apps(loadProject()).length > 0) expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      const code = readFileSync(join(ROOT, script), 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .join('\n');
      expect(code, script).toMatch(/^set -e$/m);
      expect(code, script).not.toMatch(/pipefail|set -[a-z]*o /);
    }
  });
});

// Both need apps/web (its smoke.sh and build-docs.mjs), which a product built
// without the web starter does not have (#281).
describe.skipIf(!existsSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../apps/web/smoke.sh')))("the web app's docs_served check", () => {
  // Run for real: apps/web/smoke.sh against a local server that serves a
  // fresh build of this checkout's docs. The script asks build-docs.mjs which
  // pages that build publishes, so this holds in the base (four pages) and in
  // a product (two) alike, and the failures below are the check doing its job
  // rather than a test computing its own expectation.
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const SCRIPT = join(ROOT, 'apps', 'web', 'smoke.sh');
  const tmp: string[] = [];
  const servers: Server[] = [];

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // Serves `docs` at /docs/, and the shell bundle the first check looks for.
  // `secret`: the deployment is behind Vercel Authentication, so a request without the bypass header gets its 401 login page.
  async function serve(docs: string, omit: string[] = [], shelled: string[] = [], secret?: string): Promise<string> {
    const server = createServer((req, res) => {
      if (secret !== undefined && req.headers['x-vercel-protection-bypass'] !== secret) {
        res.writeHead(401, { 'content-type': 'text/html' }).end('<title>Authentication Required</title>');
        return;
      }
      const path = (req.url ?? '/').split('?')[0]!;
      const reply = (type: string, body: string | Buffer) => (res.writeHead(200, { 'content-type': type }), res.end(body));
      // A host that falls back to the app shell, with a 200, for a file it lacks (vite preview does; a Vercel SPA rewrite would).
      const shell = '<script src="/assets/index-abc123.js"></script>';
      if (path === '/') return reply('text/html', '<script src="/assets/index-abc123.js"></script>');
      if (path === '/assets/index-abc123.js') return reply('text/javascript', 'No application here yet');
      const file = path.replace(/^\/docs\//, '') || 'index.html';
      const name = file === '' ? 'index.html' : file;
      if (path.startsWith('/docs/') && shelled.includes(name)) return reply('text/html', `<!doctype html><title>the app shell</title><div id="root"></div>${shell}`);
      if (path.startsWith('/docs/') && !omit.includes(name) && existsSync(join(docs, name))) {
        return reply('text/html', readFileSync(join(docs, name)));
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function built(): Promise<string> {
    // Resolved at run time, through a variable, so tsc does not look for a file a product without the web starter lacks.
    const buildDocsPath = join(ROOT, 'apps/web/scripts/build-docs.mjs');
    const { buildDocs } = (await import(pathToFileURL(buildDocsPath).href)) as {
      buildDocs: (opts: { root: string; out: string; env: Record<string, string> }) => unknown;
    };
    const out = join(mkdtempSync(join(tmpdir(), 'smoke-docs-')), 'docs');
    tmp.push(dirname(out));
    buildDocs({ root: ROOT, out, env: {} });
    return out;
  }

  const run = (web: string, secret = '') =>
    new Promise<{ code: number; output: string }>((done) => {
      const inherited = { ...process.env };
      delete inherited[BYPASS_SECRET_ENV];
      execFile(
        'bash',
        [SCRIPT],
        { env: { ...inherited, WEB: web, SMOKE_DOCS_ATTEMPTS: '2', SMOKE_DOCS_INTERVAL: '0', ...(secret ? { [BYPASS_SECRET_ENV]: secret } : {}) }, timeout: 60_000 },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          done({ code, output: stdout + stderr });
        },
      );
    });

  // Timeout: spawns bash on the smoke script and builds the docs (217 ms quiet); 15 s.
  it('passes against the pages this repository builds, whichever those are', { timeout: 15_000 }, async () => {
    const docs = await built();
    const result = await run(await serve(docs));
    expect(result.output).toContain('every doc page served');
    expect(result.code).toBe(0);
  });

  // Timeout: spawns bash on the smoke script; 15 s.
  it('reaches a deployment behind Vercel Authentication when the bypass secret is in the environment, and never prints it', { timeout: 30_000 }, async () => {
    const docs = await built();
    const web = await serve(docs, [], [], 'sekrit-value-123');
    const result = await run(web, 'sekrit-value-123');
    expect(result.output).toContain('every doc page served');
    expect(result.code).toBe(0);
    expect(result.output).not.toContain('sekrit-value-123');
  });

  // Timeout: one request, then spawns bash and kills it after 3 s; 15 s.
  it('is turned away by that deployment without the header, so the pass above is the header and not a lenient server', { timeout: 15_000 }, async () => {
    const docs = await built();
    const web = await serve(docs, [], [], 'sekrit-value-123');
    expect((await fetch(web)).status).toBe(401);
    expect((await fetch(web, { headers: { 'x-vercel-protection-bypass': 'sekrit-value-123' } })).status).toBe(200);
    // Without the secret the first check retries every 15 s; 3 s is enough to see that it does not pass.
    const result = await new Promise<{ output: string }>((done) => {
      const inherited = { ...process.env };
      delete inherited[BYPASS_SECRET_ENV];
      execFile('bash', [SCRIPT], { env: { ...inherited, WEB: web }, timeout: 3_000 }, (_e, stdout, stderr) => done({ output: stdout + stderr }));
    });
    expect(result.output).toContain('attempt 1: bundle=');
    expect(result.output).not.toContain('web ok');
  });

  // Timeout: spawns bash on the smoke script; 15 s.
  it('does not print the secret when a check fails with the secret set', { timeout: 15_000 }, async () => {
    const docs = await built();
    const web = await serve(docs, ['sops.html'], [], 'sekrit-value-123');
    const result = await run(web, 'sekrit-value-123');
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/missing.*\/docs\/sops\.html/);
    expect(result.output).not.toContain('sekrit-value-123');
  });

  // Timeout: spawns bash on the smoke script (151 ms quiet); 15 s.
  it('fails when a page the build publishes is not served', { timeout: 15_000 }, async () => {
    const docs = await built();
    const result = await run(await serve(docs, ['sops.html']));
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/missing.*\/docs\/sops\.html/);
  });

  // Timeout: spawns bash on the smoke script (151 ms quiet); 15 s.
  it('fails when a page is served without the heading its source gives it', { timeout: 15_000 }, async () => {
    const docs = await built();
    const page = join(docs, 'sops.html');
    writeFileSync(page, readFileSync(page, 'utf8').replace(/<title>.*<\/title>/, '<title>Something else</title>'));
    const result = await run(await serve(docs));
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/sops\.html did not render its heading/);
  });

  // step-0 exists only where the repository holds a root index.html, the base.
  // Timeout: spawns bash on the smoke script (167 ms quiet); 15 s.
  it.skipIf(!existsSync(join(ROOT, 'index.html')))(
    'fails when step-0.html is the app shell served with a 200, not the page',
    { timeout: 15_000 },
    async () => {
      const docs = await built();
      const result = await run(await serve(docs, [], ['step-0.html']));
      expect(result.code).not.toBe(0);
      expect(result.output).toMatch(/step-0\.html did not render its heading/);
    },
  );
});

describe('a reported commit reaches git as a revision', () => {
  const rejected = async (value: string) => {
    expect(isCommitSha(value)).toBe(false);
    const calls: string[][] = [];
    const git: Git = (args) => {
      calls.push(args);
      return { status: 0, stdout: '' };
    };
    const { fetchJson, asked } = server({ 'https://back.example/health': [value] });
    const result = await waitForCommit({ project: project(), name: 'back', sha: NEW, sleep: noSleep, log: quiet, fetchJson, git, attempts: 3 });
    // An unknown deployment: the gate keeps polling and never runs git on it.
    expect(result.ok).toBe(false);
    expect(asked).toHaveLength(3);
    expect(calls).toEqual([]);
  };

  it('rejects a value that starts with --', () => rejected('--output=/tmp/x'));
  it('rejects a value with spaces', () => rejected('a'.repeat(20) + ' ' + 'b'.repeat(19)));
  it('rejects a short sha', () => rejected('abc1234'));
  it('rejects an uppercase sha', () => rejected('A'.repeat(40)));

  it('accepts a full lowercase sha', () => {
    expect(isCommitSha('0123456789abcdef0123456789abcdef01234567')).toBe(true);
  });
});

// The production git runner against a real repository: an engine-only manifest
// change must read as equivalent through it, which needs its stdout.
describe('runGit, the production wrapper', () => {
  let repo = '';
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  // Timeout: spawns git in a real repository; 30 s.
  it('lets the smoke gate see an engine-only manifest change as equivalent', { timeout: 30_000 }, () => {
    repo = mkdtempSync(join(tmpdir(), 'smoke-rungit-'));
    const git = (args: string[]) => runGit(args, repo);
    const write = (engine: string) => {
      mkdirSync(join(repo, 'apps/back'), { recursive: true });
      writeFileSync(join(repo, 'apps/back/x'), 'o');
      writeFileSync(join(repo, 'project.json'), JSON.stringify({ ...project(), engine: { commit: engine } }, null, 2));
      git(['add', '-A']);
      git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c']);
      return git(['rev-parse', 'HEAD']).stdout.trim();
    };
    git(['init', '-q']);
    const deployed = write('1'.repeat(40));
    const head = write('2'.repeat(40));
    expect(git(['rev-parse', 'HEAD']).stdout).toMatch(/^[0-9a-f]{40}\n$/);
    expect(buildIsEquivalent({ git, project: project(), name: 'back', deployedSha: deployed, sha: head })).toBe(true);
    // And a change to the app itself is still not equivalent.
    writeFileSync(join(repo, 'apps/back/x'), 'changed');
    git(['add', '-A']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c']);
    const later = git(['rev-parse', 'HEAD']).stdout.trim();
    expect(buildIsEquivalent({ git, project: project(), name: 'back', deployedSha: deployed, sha: later })).toBe(false);
  });
});

describe('notProductionBranch', () => {
  const main = { ...project(), productionBranch: 'main' };
  it('defaults to develop: a push to develop runs, a push to main is skipped', () => {
    expect(notProductionBranch({ project: project(), ref: 'refs/heads/develop', eventName: 'push' })).toBeNull();
    expect(notProductionBranch({ project: project(), ref: 'refs/heads/main', eventName: 'push' })).toBe(
      'not the production branch (refs/heads/main); nothing to smoke',
    );
  });
  it('with productionBranch main: main runs, develop and tags are skipped', () => {
    expect(notProductionBranch({ project: main, ref: 'refs/heads/main', eventName: 'push' })).toBeNull();
    expect(notProductionBranch({ project: main, ref: 'refs/heads/develop', eventName: 'push' })).toMatch(/^not the production branch \(refs\/heads\/develop\); nothing to smoke$/);
    expect(notProductionBranch({ project: main, ref: 'refs/tags/main', eventName: 'push' })).toMatch(/not the production branch/);
  });
  it('never skips an uptime check or a manual dispatch, nor a run with no ref', () => {
    expect(notProductionBranch({ project: main, ref: 'refs/heads/develop', eventName: 'schedule' })).toBeNull();
    expect(notProductionBranch({ project: main, ref: 'refs/heads/develop', eventName: 'workflow_dispatch' })).toBeNull();
    expect(notProductionBranch({ project: main, ref: undefined, eventName: 'push' })).toBeNull();
  });
  it('branchOfRef reads only branch refs', () => {
    expect(branchOfRef('refs/heads/release/1')).toBe('release/1');
    expect(branchOfRef('refs/tags/v1')).toBeNull();
    expect(branchOfRef(undefined)).toBeNull();
  });
});

describe('develop smoke', () => {
  const main = { ...project(), productionBranch: 'main' } as Project;
  it('a push to develop is the develop preview only when main is the production branch', () => {
    expect(isDevelopPush({ project: main, ref: 'refs/heads/develop', eventName: 'push' })).toBe(true);
    expect(isDevelopPush({ project: project(), ref: 'refs/heads/develop', eventName: 'push' })).toBe(false);
    expect(isDevelopPush({ project: main, ref: 'refs/heads/main', eventName: 'push' })).toBe(false);
    expect(isDevelopPush({ project: main, ref: 'refs/heads/develop', eventName: 'schedule' })).toBe(false);
  });
  it('derives the develop alias per app from project and team', () => {
    expect(branchAlias({ project: 'thing-back', team: 't' }, 'develop')).toBe('https://thing-back-git-develop-t.vercel.app');
    const developed = developProject(main);
    expect(developed.apps.back!.deploy!.url).toBe('https://thing-back-git-develop-t.vercel.app');
    expect(developed.apps.front!.deploy!.url).toBe('https://thing-front-git-develop-t.vercel.app');
    expect(developed.apps.tool!.deploy).toBeUndefined();
    expect(main.apps.back!.deploy!.url).toBe('https://back.example'); // the input is not mutated
  });
  it('smoke gates and checks the develop alias URLs, not production', async () => {
    const { fetchJson, asked } = server({ 'https://thing-back-git-develop-t.vercel.app/health': [NEW], 'https://thing-front-git-develop-t.vercel.app/version.json': [NEW] });
    const urls: Record<string, string>[] = [];
    const result = await smoke({ project: developProject(main), sha: NEW, fetchJson, git: gitSays(1), sleep: noSleep, run: (_s, u) => (urls.push(u), 0), log: quiet });
    expect(result.ok).toBe(true);
    expect(asked.every((u) => u.includes('-git-develop-t.vercel.app'))).toBe(true);
    expect(urls[0]!.BACK).toBe('https://thing-back-git-develop-t.vercel.app');
  });
});

describe('scripts/smoke.mjs as a process', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  // Runs against a project.json written for the case (nothing deployed), never the repository's own, so the
  // answer holds in every product whatever its productionBranch or deployed apps.
  const run = (ref: string, manifest: object, event = 'push') =>
    new Promise<{ code: number; out: string }>((done) => {
      const dir = mkdtempSync(join(tmpdir(), 'smoke-proc-'));
      dirs.push(dir);
      const file = join(dir, 'project.json');
      writeFileSync(file, JSON.stringify(manifest));
      execFile(
        'node',
        ['scripts/smoke.mjs'],
        { cwd: root, env: { ...process.env, SMOKE_PROJECT_JSON: file, GITHUB_REF: ref, GITHUB_EVENT_NAME: event, GITHUB_SHA: '' } },
        (error, stdout) => done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: stdout }),
      );
    });
  const bare = { name: 'thing', apps: { svc: { path: 'apps/svc', toolchain: 'python', reads: ['apps/svc'] } } };
  const onMain = { ...bare, productionBranch: 'main' };

  // Timeout: spawns node; 30 s.
  it('with productionBranch absent, exits 0 with a one-line message on a push to another branch', { timeout: 30_000 }, async () => {
    const result = await run('refs/heads/main', bare);
    expect(result.code).toBe(0);
    expect(result.out.trim()).toBe('not the production branch (refs/heads/main); nothing to smoke');
  });

  // Timeout: spawns node; 30 s.
  it('with productionBranch absent, goes on to smoke on a push to develop', { timeout: 30_000 }, async () => {
    const result = await run('refs/heads/develop', bare);
    expect(result.out).not.toMatch(/not the production branch/);
    expect(result.out).toMatch(/nothing is deployed/);
  });

  // Timeout: spawns node; 30 s.
  it('with productionBranch main, skips a push to a feature branch', { timeout: 30_000 }, async () => {
    const result = await run('refs/heads/feature-x', onMain);
    expect(result.code).toBe(0);
    expect(result.out.trim()).toBe('not the production branch (refs/heads/feature-x); nothing to smoke');
  });

  // Timeout: spawns node; 30 s.
  it('with productionBranch main, goes on to smoke on a push to main', { timeout: 30_000 }, async () => {
    const result = await run('refs/heads/main', onMain);
    expect(result.out).not.toMatch(/not the production branch/);
    expect(result.out).toMatch(/nothing is deployed/);
  });

  // Timeout: spawns node; 30 s.
  it('fails naming SMOKE_PROJECT_JSON and its path when unreadable, rather than falling back to the repository project.json', { timeout: 30_000 }, async () => {
    const missing = '/nonexistent/project.json';
    const result = await new Promise<{ code: number; err: string }>((done) =>
      execFile(
        'node',
        ['scripts/smoke.mjs'],
        { cwd: root, env: { ...process.env, SMOKE_PROJECT_JSON: missing, GITHUB_REF: 'refs/heads/develop', GITHUB_EVENT_NAME: 'push', GITHUB_SHA: '' } },
        (error, _stdout, stderr) => done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, err: stderr }),
      ),
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain('SMOKE_PROJECT_JSON');
    expect(result.err).toContain(missing);
  });
});
