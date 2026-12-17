#!/usr/bin/env node
/**
 * Triage a red GitHub Actions run: for each failing job, is it the change,
 * the machine, flaky, already failing before, or can it not be told?
 *
 *   node scripts/triage.mjs <run URL or run id> [--repo owner/name] [--json] [--all]
 *
 * Needs Node 18 or later, `gh` signed in, and a clone of this repository with
 * `npm run build` done so `dist/` is there. Reads only, and only through
 * `gh`: the run, its jobs, each failing job's log, the pull request's changed
 * files (with their diffs), the same workflow's run at the pull request's base
 * commit (or the nearest green one before it), and other runs of the same
 * commit and event. The deciding is done by `triageJob()` in `src/triage.ts`,
 * which is pure.
 *
 * Exit code: 0 for any answer, including a green run. 2 when it could not
 * answer: bad arguments, `gh` not signed in, a run that is not there, or any
 * `gh` call that failed.
 *
 * TRIAGE_GH_CACHE=<dir> keeps the `gh` answers in that folder and reuses them,
 * for running it again on the same runs without fetching again.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanLog, foldIds, oneLine, triageJob } from '../dist/index.js';

const USAGE = 'usage: node scripts/triage.mjs <run URL or run id> [--repo owner/name] [--json] [--all]';

/** A failure that ends the command with exit code 2 and one line, no stack trace. */
class Stop extends Error {}

function parseArgs(argv) {
  const args = { target: null, repo: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--all') args.all = true;
    else if (a === '--repo') args.repo = argv[++i] ?? null;
    else if (a === '-h' || a === '--help') {
      console.log(USAGE);
      process.exit(0);
    } else if (a.startsWith('-')) throw new Stop(`unknown option ${a}\n${USAGE}`);
    else args.target = a;
  }
  if (!args.target) throw new Stop(USAGE);
  return args;
}

const cacheDir = process.env.TRIAGE_GH_CACHE || null;
if (cacheDir) mkdirSync(cacheDir, { recursive: true });

/** `gh` with these arguments, as text. Any failure stops the command. */
function gh(args) {
  const key = cacheDir ? join(cacheDir, createHash('sha256').update(args.join('\u0000')).digest('hex').slice(0, 24)) : null;
  if (key && existsSync(key)) return readFileSync(key, 'utf8');
  let out;
  try {
    out = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 29, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    if (e.code === 'ENOENT') throw new Stop('gh is not installed or not on the PATH');
    const said = oneLine(String(e.stderr || e.message)) ?? 'no message';
    throw new Stop(`gh ${args.filter((a) => !a.startsWith('--')).join(' ')} failed: ${said}`);
  }
  if (key) writeFileSync(key, out);
  return out;
}
const api = (path) => JSON.parse(gh(['api', path]));
/** Every page of a list endpoint, as one array. */
const apiList = (path) => JSON.parse(gh(['api', '--paginate', '--slurp', path])).flat();
const jobLog = (repo, jobId) => cleanLog(gh(['api', '--allow-escape-sequences', `repos/${repo}/actions/jobs/${jobId}/logs`]));

function resolveTarget(target, repoFlag) {
  const m = /github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)/.exec(target);
  if (m) return { repo: repoFlag ?? m[1], runId: m[2] };
  if (!/^\d+$/.test(target)) throw new Stop(`not a run URL or a run id: ${target}\n${USAGE}`);
  if (repoFlag) return { repo: repoFlag, runId: target };
  try {
    return { repo: gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim(), runId: target };
  } catch {
    throw new Stop(`give --repo owner/name, or run this inside a clone of the repository\n${USAGE}`);
  }
}

const stepFacts = (job) =>
  (job.steps ?? []).map((s) => ({ name: s.name ?? null, number: s.number ?? null, status: s.status ?? null, conclusion: s.conclusion ?? null }));

/** The pull request a run tested, from the run, from its commit, or by its branch. */
function pullRequestOf(repo, run) {
  const pr = (run.pull_requests ?? [])[0];
  if (pr) return { number: pr.number, baseSha: pr.base?.sha ?? null, baseRef: pr.base?.ref ?? null, how: null };
  const list = api(`repos/${repo}/commits/${run.head_sha}/pulls`);
  let found = list.find((p) => p.head?.sha === run.head_sha) ?? list[0];
  let how = null;
  if (!found && run.head_branch) {
    // The commit may no longer be the pull request's head (a force push, a closed PR).
    const owner = repo.split('/')[0];
    found = api(`repos/${repo}/pulls?head=${encodeURIComponent(`${owner}:${run.head_branch}`)}&state=all&per_page=10`)[0];
    if (found) {
      how = found.head?.sha === run.head_sha
        ? `found by its branch ${run.head_branch}`
        : `found by its branch ${run.head_branch}; its head is now ${String(found.head?.sha).slice(0, 8)}, so the changed files are those of the pull request today`;
    }
  }
  return found ? { number: found.number, baseSha: found.base?.sha ?? null, baseRef: found.base?.ref ?? null, how } : null;
}

/** What a run is, in words: whose run, of what event, on which branch. */
function describeRun(r) {
  const n = (r.pull_requests ?? [])[0]?.number;
  const who = r.event === 'pull_request' || r.event === 'pull_request_target'
    ? `${n ? `PR #${n}'s` : 'a pull request'} run on ${r.head_branch} (it tests that branch merged into its own base)`
    : `a ${r.event} run on ${r.head_branch}`;
  return `run ${r.id}, ${who}, at ${String(r.head_sha).slice(0, 8)}, ${r.conclusion}`;
}

/**
 * The same workflow's run at the base commit, whatever its outcome (green
 * preferred, then newest); if there is none, the nearest green run on a
 * commit before it.
 */
function findBaseRun(repo, run, pr) {
  if (!pr || !pr.baseSha) return { run: null, note: 'nothing: no pull request was found for this run' };
  const atBase = api(`repos/${repo}/actions/workflows/${run.workflow_id}/runs?head_sha=${pr.baseSha}&per_page=50`).workflow_runs
    .filter((r) => r.status === 'completed')
    .sort((a, b) => Number(b.conclusion === 'success') - Number(a.conclusion === 'success') || b.id - a.id);
  if (atBase.length > 0) {
    const b = atBase[0];
    return { run: b, note: `${describeRun(b)}. That is the commit on ${pr.baseRef} where PR #${pr.number} starts` };
  }
  const commits = api(`repos/${repo}/commits?sha=${pr.baseSha}&per_page=100`);
  const green = api(`repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(pr.baseRef ?? '')}&status=success&per_page=100`).workflow_runs;
  for (let i = 0; i < commits.length; i++) {
    const hit = green.find((r) => r.head_sha === commits[i].sha);
    if (hit) {
      return { run: hit, note: `${describeRun(hit)}. It is the nearest green run, ${i} commit${i === 1 ? '' : 's'} before ${pr.baseSha.slice(0, 8)} on ${pr.baseRef}, where PR #${pr.number} starts and which has no run` };
    }
  }
  return { run: null, note: `nothing: no run of this workflow at ${pr.baseSha.slice(0, 8)} on ${pr.baseRef} or on the 100 commits before it` };
}

/**
 * Other completed runs of the same workflow, commit AND event, and earlier
 * attempts of this run. A pull_request run tests a merge, a push run the
 * commit itself, so only the same event tests the same tree.
 */
function sameCommitRuns(repo, run) {
  const runs = api(`repos/${repo}/actions/workflows/${run.workflow_id}/runs?head_sha=${run.head_sha}&per_page=50`).workflow_runs
    .filter((r) => r.id !== run.id && r.status === 'completed' && r.event === run.event);
  const out = runs.map((r) => ({ runId: r.id, jobsPath: `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100` }));
  for (let a = 1; a < (run.run_attempt ?? 1); a++) {
    out.push({ runId: `${run.id} attempt ${a}`, jobsPath: `repos/${repo}/actions/runs/${run.id}/attempts/${a}/jobs?per_page=100` });
  }
  return out;
}

/** The job of this name in another run, with its log. */
function sameJobIn(repo, jobsPath, name, runId) {
  const job = (api(jobsPath).jobs ?? []).find((j) => j.name === name);
  if (!job) return null;
  return { runId, conclusion: job.conclusion ?? null, log: jobLog(repo, job.id) };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const { repo, runId } = resolveTarget(args.target, args.repo);

  const run = api(`repos/${repo}/actions/runs/${runId}`);
  const jobs = apiList(`repos/${repo}/actions/runs/${runId}/jobs?per_page=100`).flatMap((p) => p.jobs ?? []);
  const failing = jobs.filter((j) => j.conclusion === 'failure');

  const pr = failing.length > 0 ? pullRequestOf(repo, run) : null;
  const changedFiles = pr
    ? apiList(`repos/${repo}/pulls/${pr.number}/files?per_page=100`).map((f) => ({ path: f.filename, status: f.status, patch: f.patch ?? null }))
    : null;
  const base = failing.length > 0 ? findBaseRun(repo, run, pr) : { run: null, note: 'nothing' };
  const others = failing.length > 0 ? sameCommitRuns(repo, run) : [];

  const results = [];
  for (const job of failing) {
    const log = jobLog(repo, job.id);
    const baseJob = base.run ? sameJobIn(repo, `repos/${repo}/actions/runs/${base.run.id}/jobs?per_page=100`, job.name, base.run.id) : null;
    const sameCommit = others.map((o) => sameJobIn(repo, o.jobsPath, job.name, o.runId)).filter((x) => x !== null);
    const triage = triageJob({ name: job.name, steps: stepFacts(job), log, changedFiles, base: baseJob, sameCommit });
    results.push({ jobId: job.id, url: job.html_url, baseJobFound: baseJob !== null, ...triage });
  }

  const report = {
    repo,
    run: { id: run.id, url: run.html_url, workflow: run.name, event: run.event, branch: run.head_branch, sha: run.head_sha, status: run.status, conclusion: run.conclusion, attempt: run.run_attempt },
    pullRequest: pr ? { number: pr.number, base: pr.baseRef, baseSha: pr.baseSha, changedFiles: changedFiles?.length ?? null, note: pr.how } : null,
    base: { runId: base.run?.id ?? null, note: base.note },
    sameCommitRuns: others.map((o) => o.runId),
    jobs: results,
  };

  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printText(report, jobs, args.all === true);
}

const ORDER = ['change', 'cant_tell', 'already_failing', 'flaky', 'machine'];
const WORD = { machine: 'machine', change: 'change', flaky: 'flaky', already_failing: 'already failing', cant_tell: "can't tell" };

function printText(report, jobs, all) {
  const r = report.run;
  // The pull request is looked up only when something failed.
  const prText = report.pullRequest ? `, PR #${report.pullRequest.number} into ${report.pullRequest.base}` : report.jobs.length > 0 ? ', no pull request found' : '';
  console.log(`${report.repo} run ${r.id} (${r.workflow}, ${r.event}, ${r.branch} at ${String(r.sha).slice(0, 8)}${prText})`);
  if (report.pullRequest?.note) console.log(`Pull request ${report.pullRequest.note}.`);
  if (report.jobs.length === 0) {
    if (r.status === 'completed') console.log('No job failed, nothing to triage.');
    else console.log(`No job has failed yet (the run is ${r.status}), nothing to triage.`);
    return;
  }
  if (r.status !== 'completed') console.log(`The run is still ${r.status}; only jobs that have already failed are triaged.`);
  for (const job of report.jobs) {
    const parts = ORDER.filter((k) => job.counts[k] > 0).map((k) => `${WORD[k]} ${job.counts[k]}`);
    console.log('');
    console.log(`${job.name}: ${headline(job.counts)} (${parts.join(', ')})`);
    if (!job.baseJobFound && report.base.runId !== null) console.log('  The base run has no job of this name.');
    for (const k of ORDER) {
      // Items with the same answer, reason and evidence line are one finding: print it once.
      const groups = new Map();
      for (const it of job.items.filter((i) => i.answer === k)) {
        const key = `${it.reason}\u0000${it.evidence ?? ''}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(it);
      }
      for (const group of groups.values()) {
        const first = group[0];
        console.log(`  ${WORD[k].padEnd(15)} ${group.length === 1 ? first.id : `${group.length} items, one reason:`}`);
        console.log(`                  ${first.reason}`);
        if (first.evidence) console.log(`                  > ${first.evidence}`);
        if (group.length > 1) for (const line of foldIds(group.map((it) => it.id), { all: all || k !== 'machine' })) console.log(`                    - ${line}`);
      }
    }
  }
  console.log('');
  console.log(`Compared with ${report.base.note}.`);
}

/** One plain phrase for a job. */
function headline(c) {
  const kinds = ORDER.filter((k) => c[k] > 0);
  if (kinds.length === 1) {
    return { machine: 'the machine', change: 'the change', flaky: 'flaky', already_failing: 'already failing before', cant_tell: "can't tell" }[kinds[0]];
  }
  return 'mixed';
}

try {
  main();
} catch (e) {
  if (e instanceof Stop) console.error(`triage: ${e.message}`);
  else console.error(`triage: ${oneLine(String(e?.message ?? e)) ?? 'failed'}`);
  process.exit(2);
}
