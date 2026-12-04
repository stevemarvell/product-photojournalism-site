// Post-deploy smoke, for whatever project.json says is deployed.
//
// smoke.yml stays generic: the AI layer owns only the part that is the same
// for every app and every provider, and each app and its provider own the
// rest:
//
// 1. The freshness gate — the one check that tells a *current* deployment
//    from a stale one. A commit touching only a path outside a watch list
//    can fall through and silently deploy nothing, while every other check
//    passes, because each asks whether the deployed API is correct and none
//    asks whether it is *this* one. Each deployed app reports the commit it
//    was built from at its `deploy.commitEndpoint`. The gate accepts this
//    commit, or an older one whose build inputs are identical according to
//    its provider — which is what a build its provider's ignore step skipped
//    leaves behind (scripts/deploy/index.mjs's registry; "vercel"'s is
//    scripts/deploy/vercel/smoke.mjs) — asked through the same function
//    the ignore step uses (project.mjs's buildInputsChanged), so the two
//    cannot disagree. A skipped build passes at
//    once; a build that should have happened still has to show up.
// 2. The app's own checks, in the script its `smoke` field names, with every
//    deployed app's URL in the environment under its name upper-cased
//    ($API, $WEB), since one app's checks can need another's origin (CORS).
//
// Apps run in project.json order, each gate before its checks, and the first
// failure stops the run. Ceiling: GATE_ATTEMPTS × GATE_INTERVAL_MS per app,
// declared in docs/sops.md.
//
// A scheduled run (uptime monitoring) and a manual workflow_dispatch have no
// new commit to wait for, so gateForEvent turns the freshness gate off for
// exactly those two triggers: smoke() then accepts whatever each app
// currently reports — still logging what that is, and still failing the app
// if its commit endpoint reports nothing at all — and goes straight to that
// app's own checks. Every other trigger, including one this doesn't
// recognise, gates: fail closed, not open, on the unexpected case.
//
// When nothing in project.json is deployed, smoke.yml checks
// `node scripts/project.mjs --has-deploy` before this ever runs; this module
// does not have to know that, since `deployed(project)` is then empty and
// the loop below simply does nothing.
//
// Which branch publishes production is project.json's `productionBranch`
// (default `develop`). smoke.yml runs on a push to `develop` and to `main`, and
// a push to any branch but that one exits 0 here with nothing checked: a
// product whose `develop` is a preview has no production deployment
// for that commit to wait for. See notProductionBranch. That push is instead
// smoked as the develop preview: when productionBranch is `main`, a push to `develop`
// checks each app's branch alias (the provider derives it) (same gate,
// same app checks). See isDevelopPush, developProject; docs/releases.md.
//
// Usage (smoke.yml runs it with a full-history checkout, fetch-depth: 0):
//     node scripts/smoke.mjs            # the commit is $GITHUB_SHA, the
//                                        # gate follows $GITHUB_EVENT_NAME
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, provider } from './deploy/index.mjs';
import { ROOT, deployed, loadProject, productionBranch } from './project.mjs';

// A deployment behind its provider's deployment protection (Vercel Authentication)
// answers 401 with a login page unless the request carries the provider's
// bypass header. An app says it is behind that with `deploy.protected: true`
// in project.json, so a missing secret is known before any request is made.
// The provider (scripts/deploy/index.mjs; vercel's is `bypass` in
// scripts/deploy/vercel/smoke.mjs) names the header and the environment
// variable carrying the secret. The secret is sent only to a protected app, only
// as that header, never follows a redirect, and is never written to a log: no
// message below interpolates it.
export const GATE_ATTEMPTS = 40;
export const GATE_INTERVAL_MS = 15_000;

/** The provider's bypass description for `app`, or null for an app that is not protected. */
function bypassOf(app) {
  return app.deploy?.protected ? provider(app.deploy.provider).bypass : null;
}

/** The headers a request to `app` carries: the bypass header for a protected app when `env` has its secret, else none. */
export function bypassHeaders(app, env) {
  const bypass = bypassOf(app);
  return bypass && env[bypass.secretEnv] ? { [bypass.header]: env[bypass.secretEnv] } : {};
}

/** A message when a protected deployed app has no secret in `env` to get past its protection, else null. Names the secret and the human step. */
export function missingSecretProblem(project, env) {
  const missing = deployed(project).flatMap(([name, app]) => {
    const bypass = bypassOf(app);
    return bypass && !env[bypass.secretEnv] ? [{ name, bypass }] : [];
  });
  if (missing.length === 0) return null;
  return missing
    .map(({ name, bypass }) => `${name} is behind deployment protection (deploy.protected in project.json) but the repository secret ${bypass.secretEnv} is not set. A person must create it: ${bypass.setup}.`)
    .join(' ');
}

/** The environment variables that carry a bypass secret, for every provider. */
export function bypassEnvNames() {
  return Object.values(PROVIDERS).map((p) => p.bypass.secretEnv);
}

/** A fetchJson over `fetchFn`. A request carrying a bypass header never follows a redirect: Node's fetch would forward the header to wherever it points. */
export function httpFetchJson(fetchFn = fetch) {
  return async (url, headers = {}) => {
    const guarded = Object.keys(headers).length > 0;
    const response = await fetchFn(url, { headers, redirect: guarded ? 'manual' : 'follow', signal: AbortSignal.timeout(30_000) });
    if (guarded && response.status >= 300 && response.status < 400) throw new Error(`${response.status} redirect not followed: a request carrying the bypass header stays on its own origin`);
    if (!response.ok) throw new Error(`${response.status}`);
    return response.json();
  };
}

/** Every deployed app's URL, keyed by its name upper-cased: { API: ..., WEB: ... }. */
export function appUrls(project) {
  return Object.fromEntries(deployed(project).map(([name, app]) => [name.toUpperCase().replace(/[^A-Z0-9]/g, '_'), app.deploy.url]));
}

export function isCommitSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

/** The production git runner: stdout matters, buildInputsChanged reads `git show`. */
export function runGit(args, cwd = ROOT) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { status: result.status ?? -1, stdout: result.stdout ?? '' };
}

async function reportedCommit(fetchJson, url, headers = {}) {
  try {
    const body = await fetchJson(url, headers);
    // Reaches `git diff` and `git show` as a revision: anything but a full
    // lowercase SHA is an unknown deployment, which keeps polling and fails safe.
    return isCommitSha(body?.commit) ? body.commit : '';
  } catch {
    return ''; // A cold start or a stale route: not an answer yet, go round again.
  }
}

/** Wait until the app reports `sha`, or a commit with identical build inputs. */
export async function waitForCommit({ project, name, sha, fetchJson, git, sleep, log, attempts = GATE_ATTEMPTS, headers = {} }) {
  const app = project.apps[name];
  const endpoint = `${app.deploy.url}${app.deploy.commitEndpoint}`;
  const { buildIsEquivalent } = provider(app.deploy.provider);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const deployedSha = await reportedCommit(fetchJson, endpoint, headers);
    log(`${name} attempt ${attempt}: deployed=${deployedSha || '<none>'}`);
    if (deployedSha === sha) return { ok: true, reason: `${name} is serving this commit` };
    if (deployedSha && buildIsEquivalent({ git, project, name, deployedSha, sha })) {
      return { ok: true, reason: `${name} is serving ${deployedSha}, whose inputs match this commit; its build was skipped` };
    }
    if (attempt < attempts) await sleep(GATE_INTERVAL_MS);
  }
  return { ok: false, reason: `${name} never reported ${sha} after ${attempts} attempts; it is serving an older build` };
}

/** Whether this trigger names a commit the deployment must match. Only an
 * explicit `schedule` or manual `workflow_dispatch` has nothing new to wait
 * for (see smoke()); every other trigger, including one this doesn't
 * recognise or that isn't set at all, gates — failing open here would mean
 * an unexpected event (a push under a name this hasn't been taught) quietly
 * skips the one check that catches a stale deploy. */
export function gateForEvent(eventName) {
  return eventName !== 'schedule' && eventName !== 'workflow_dispatch';
}

/** The short branch name in a GITHUB_REF (`refs/heads/main` is `main`); null for a tag, a pull request ref, or nothing. */
export function branchOfRef(ref) {
  const match = /^refs\/heads\/(.+)$/.exec(ref ?? '');
  return match ? match[1] : null;
}

/** A push to a branch that is not the production branch has no production deployment to wait for: the message to
 * print and exit 0 on, or null when smoke should run. `schedule` and `workflow_dispatch` are never skipped: they
 * check whatever is live, and their GITHUB_REF is the default branch or whichever branch was dispatched, not a
 * commit that should have deployed. No ref at all is not skipped either: fail closed, not open. */
export function notProductionBranch({ project, ref, eventName }) {
  if (eventName === 'schedule' || eventName === 'workflow_dispatch' || !ref) return null;
  const branch = branchOfRef(ref);
  if (branch !== null && branch === productionBranch(project)) return null;
  return `not the production branch (${ref}); nothing to smoke`;
}

/** Whether this run is a push to `develop` while production is published from `main`: the develop-preview case. */
export function isDevelopPush({ project, ref, eventName }) {
  return eventName === 'push' && branchOfRef(ref) === 'develop' && productionBranch(project) === 'main';
}

/** `project` with every deployed app's `deploy.url` replaced by its `develop` branch alias. Apps without a deploy block are untouched. */
export function developProject(project) {
  const apps = Object.fromEntries(
    Object.entries(project.apps).map(([name, app]) =>
      app.deploy ? [name, { ...app, deploy: { ...app.deploy, url: provider(app.deploy.provider).branchAlias(app.deploy, 'develop') } }] : [name, app],
    ),
  );
  return { ...project, apps };
}

/** Gate and check every deployed app. Stops at the first failure.
 * `gate: false` (a scheduled or manually dispatched run) skips the
 * freshness wait entirely: each app is checked once, its reported commit is
 * logged for the record, and its own checks run regardless of whether that
 * commit matches `sha`. */
export async function smoke({ project, sha, fetchJson, git, sleep, run, log, gate = true, env = {} }) {
  // Nothing deployed (an engine-only product, or an app not yet through
  // `deploy:add`) leaves nothing to wait for or check, so no commit is needed
  // either: the answer does not depend on $GITHUB_SHA. Anything deployed still
  // fails closed without one, just below.
  if (deployed(project).length === 0) return { ok: true, reason: 'nothing is deployed (no app has a deploy block): nothing to check' };
  if (gate && !sha) return { ok: false, reason: 'no commit to check: GITHUB_SHA is not set' };
  const missing = missingSecretProblem(project, env);
  if (missing) return { ok: false, reason: missing };
  const urls = appUrls(project);
  for (const [name, app] of deployed(project)) {
    const headers = bypassHeaders(app, env);
    if (gate) {
      log(`::group::${name}: freshness gate`);
      const result = await waitForCommit({ project, name, sha, fetchJson, git, sleep, log, headers });
      log(result.reason);
      log('::endgroup::');
      if (!result.ok) return result;
    } else {
      const endpoint = `${app.deploy.url}${app.deploy.commitEndpoint}`;
      const deployedSha = await reportedCommit(fetchJson, endpoint, headers);
      if (!deployedSha) {
        return { ok: false, reason: `${name} is unreachable: its commit endpoint (${endpoint}) reported nothing` };
      }
      log(`${name}: freshness gate skipped (no new commit to wait for); accepting whatever is deployed, serving ${deployedSha}`);
    }
    if (app.smoke) {
      const status = run(app.smoke, urls, app.deploy.protected ? { [bypassOf(app).secretEnv]: env[bypassOf(app).secretEnv] } : {});
      if (status !== 0) return { ok: false, reason: `${name}: ${app.smoke} failed (exit ${status})` };
    }
  }
  return {
    ok: true,
    reason: gate
      ? 'every deployed app is current and passed its checks'
      : 'every deployed app answered and passed its checks (freshness gate skipped: no new commit to wait for)',
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // SMOKE_PROJECT_JSON points the process at another project.json (the process tests use it, so they do not
  // depend on the repository running them); unset, it is the repository's own.
  let loaded;
  try {
    loaded = process.env.SMOKE_PROJECT_JSON ? loadProject(process.env.SMOKE_PROJECT_JSON) : loadProject();
  } catch (error) {
    const source = process.env.SMOKE_PROJECT_JSON ? `SMOKE_PROJECT_JSON (${process.env.SMOKE_PROJECT_JSON})` : 'project.json';
    console.error(`cannot load ${source}: ${error.message}`);
    process.exit(1);
  }
  const target = { project: loaded, ref: process.env.GITHUB_REF, eventName: process.env.GITHUB_EVENT_NAME };
  // A push to develop when main is production is the develop preview: check the develop alias instead of skipping.
  const developPush = isDevelopPush(target);
  const project = developPush ? developProject(loaded) : loaded;
  if (developPush) console.log('develop: checking the develop branch alias of each deployed app');
  const skipped = developPush ? null : notProductionBranch(target);
  if (skipped) {
    console.log(skipped);
    process.exit(0);
  }
  const result = await smoke({
    project,
    sha: process.env.GITHUB_SHA,
    gate: gateForEvent(process.env.GITHUB_EVENT_NAME),
    env: process.env,
    fetchJson: httpFetchJson(),
    git: runGit,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // Every provider's bypass secret is stripped from the inherited environment and added back only for a protected app's script.
    run: (script, urls, extraEnv = {}) => {
      const inherited = { ...process.env };
      for (const name of bypassEnvNames()) delete inherited[name];
      return spawnSync('bash', [script], { cwd: ROOT, stdio: 'inherit', env: { ...inherited, ...urls, ...extraEnv } }).status ?? -1;
    },
    log: (line) => console.log(line),
  });
  console.log(result.reason);
  process.exit(result.ok ? 0 : 1);
}
