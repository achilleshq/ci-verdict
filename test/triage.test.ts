/**
 * `triageJob()` and the splitter under it.
 *
 * The vitest, tsc and Docker excerpts are cut from real GitHub Actions logs of
 * one repository's pull request builds on 2026-12-16 (timestamps and colour
 * codes already removed, as `cleanLog` does, unless a test is about that). They
 * are kept short and hold nothing secret. The jest, pytest and node:test
 * excerpts are written by hand in those tools' formats, because none of the
 * real runs used them; each says so.
 */

import { describe, expect, it } from 'vitest';
import {
  changedFileFor,
  cleanLog,
  exercisedChange,
  failingStepLines,
  foldIds,
  imageDefinitionChanged,
  isOrdinaryAssertion,
  machineSignal,
  readTestOutcomes,
  repoPath,
  runtimeLines,
  splitFailures,
  triageJob,
} from '../src/triage.js';
import type { ChangedFile, OtherJobRun, TriageJobInput } from '../src/triage.js';
import type { StepFacts } from '../src/attribution.js';

/* ---------------------------------------------------------------- excerpts */

/** case A, check job, `pnpm typecheck` step: tsc on a file the pull request adds. */
const TSC_LOG = [
  'packages/workspace typecheck$ tsc -p tsconfig.json --noEmit',
  '##[error]packages/workspace/src/install-settings.ts(137,23): error TS1161: Unterminated regular expression literal.',
  '##[error]packages/workspace/src/install-settings.ts(139,2): error TS1128: Declaration or statement expected.',
  '##[error]packages/workspace/src/install-settings.ts(139,3): error TS1161: Unterminated regular expression literal.',
  '##[error]Process completed with exit code 2.',
].join('\n');

/** case A, sandbox job: vitest cannot even transform the file the pull request adds. */
const TRANSFORM_LOG = [
  ' ❯ packages/workspace/test/docker.test.ts (0 test)',
  '',
  ' FAIL  packages/workspace/test/docker.test.ts [ packages/workspace/test/docker.test.ts ]',
  'Error: Transform failed with 1 error:',
  '/home/runner/work/core/core/packages/workspace/src/install-settings.ts:137:74: ERROR: Unterminated regular expression',
  '  Plugin: vite:esbuild',
  ' ❯ failureErrorWithLog node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js:1752:15',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '##[error]Process completed with exit code 1.',
].join('\n');

/** case C, sandbox job: the sandbox image does not build; a second failure follows from it. */
const SANDBOX_LOG = [
  ' FAIL  packages/workspace/test/docker.test.ts > DockerWorkspace',
  '     ↓ truncates retained output beyond maxOutputBytes',
  'EnvironmentFailure: Failed to build the App sandbox image app-sandbox:de1176b5360e4a93 from packages/workspace/Dockerfile',
  ' ❯ buildSandboxImage packages/workspace/src/docker.ts:2865:11',
  ' ❯ packages/workspace/test/docker.test.ts:272:20',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯',
  '',
  ' FAIL  packages/workspace/test/docker.test.ts > the sandbox cache location',
  'SandboxError: Failed to prepare the sandbox environment: RUNTIME_UNSUPPORTED',
  ' ❯ DockerWorkspaceProvider.provision packages/workspace/src/docker.ts:2225:11',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯',
].join('\n');

/** A Docker test file whose setup pulls an image and asserts the exit status (case D). */
const PULL_BLOCK = [
  ' FAIL  packages/repository/test/hostile-sandbox-docker.test.ts [ packages/repository/test/hostile-sandbox-docker.test.ts ]',
  'AssertionError: expected 1 to be +0 // Object.is equality',
  '',
  ' ❯ packages/repository/test/hostile-sandbox-docker.test.ts:170:102',
  "    169|   if (spawnSync('docker', ['image', 'inspect', PROBE_IMAGE], { stdio: …",
  "    170|     expect(spawnSync('docker', ['pull', PROBE_IMAGE], { stdio: 'ignore…",
  '       |                                                                                                      ^',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/27]⎯',
].join('\n');

/** A Docker end-to-end test that shows only the consequence (case D). */
const DOCKER_E2E_BLOCK = [
  ' FAIL  apps/cli/test/security.test.ts > app security end to end (Docker) > proves a package with a dependency, exits normally, and deletes its temp copy',
  'AssertionError: expected false to be true // Object.is equality',
  ' ❯ apps/cli/test/security.test.ts:352:32',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/27]⎯',
].join('\n');

/** case G, check job: the registry refusal itself, in the test's own block. */
const DAEMON_BLOCK = [
  ' FAIL  packages/repository/test/host-mounts.test.ts > host mounts with real containers (Docker) > a directory a root container filled is still deleted',
  "AssertionError: Unable to find image 'node:22-slim' locally",
  'docker: Error response from daemon: authentication required - incorrect username or password',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/27]⎯',
].join('\n');

/** case C, check job: the same with a 429 from Docker Hub's token service. */
const OAUTH_429 =
  'docker: Error response from daemon: error from registry: failed to resolve reference "docker.io/library/node:22-slim": failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 429 Too Many Requests';

/** case B, check job: a Docker test that shows only the consequence. */
const DOCKER_HOST_MOUNTS_BLOCK = [
  ' FAIL  packages/repository/test/host-mounts.test.ts > host mounts with real containers (Docker) > the install container writes node_modules as the host user, so a plain delete works',
  'AssertionError: expected false to be true // Object.is equality',
  '',
  '- Expected',
  '+ Received',
  '',
  '- true',
  '+ false',
  '',
  ' ❯ packages/repository/test/host-mounts.test.ts:144:100',
  '    144|     expect(locked(() => installPackage(copy.dir, { containerPrefix: \'c…',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[35/36]⎯',
].join('\n');

/** case E, check job: a unit test in a file the pull request adds. */
const UNIT_BLOCK = [
  ' FAIL  packages/repository/test/false-blame.test.ts > fewer tests with the change > in one run, where no other run with the change could be counted: not said',
  'AssertionError: expected { before: 10, after: 7, skipped: +0 } to be undefined',
  '',
  ' ❯ packages/repository/test/false-blame.test.ts:188:21',
  '    187|     const r = compare([run()], [run([], {}, { passed: 7, total: 7 }), …',
  '    188|     expect(r.fewer).toBeUndefined();',
  '       |                     ^',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[33/36]⎯',
].join('\n');

/** case F, check job: a unit test in a file that passed on the base. */
const CHANGE_TEST_BLOCK = [
  ' FAIL  apps/cli/test/change.test.ts > which Node ran > what failed is run on the new one only when something failed, and stays a break when it fails there too',
  "AssertionError: expected [ 'a' ] to deeply equal []",
  ' ❯ apps/cli/test/change.test.ts:1210:33',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[4/38]⎯',
].join('\n');

/** case F, check job: a crash rather than an assertion. */
const TYPE_ERROR_BLOCK = [
  ' FAIL  apps/cli/test/run-page.test.ts > a run without a finding never reads as safe > a run cut short says so at the top',
  "TypeError: Cannot read properties of undefined (reading 'filter')",
  ' ❯ apps/cli/test/run-page.test.ts:301:20',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[5/38]⎯',
].join('\n');

/** The base run's check job: every file named above passed (case D's base, 0a1b2c3d). */
const BASE_LOG = [
  ' ✓ apps/cli/test/change.test.ts (103 tests) 2890ms',
  ' ✓ apps/cli/test/security.test.ts (59 tests) 271907ms',
  ' ✓ apps/cli/test/run-page.test.ts (29 tests) 173ms',
  ' ✓ packages/repository/test/hostile-sandbox-docker.test.ts (51 tests) 483968ms',
  ' ✓ packages/repository/test/host-mounts.test.ts (13 tests) 1127ms',
  ' ✓ packages/workspace/test/docker.test.ts (84 tests) 464243ms',
  ' Test Files  587 passed | 6 skipped (593)',
].join('\n');

/* ----------------------------------------------------------------- helpers */

const steps = (failing: string): StepFacts[] => [
  { name: 'Set up job', number: 1, status: 'completed', conclusion: 'success' },
  { name: 'Run actions/checkout@v4', number: 2, status: 'completed', conclusion: 'success' },
  { name: failing, number: 3, status: 'completed', conclusion: 'failure' },
];

const base: OtherJobRun = { runId: 1000000001, conclusion: 'success', log: BASE_LOG };

const changed = (...entries: [string, string][]): ChangedFile[] => entries.map(([path, status]) => ({ path, status }));

function job(log: string, over: Partial<TriageJobInput> = {}): TriageJobInput {
  return { name: 'check (ubuntu-latest)', steps: steps('Test'), log, changedFiles: changed(['packages/x/src/a.ts', 'modified']), base, sameCommit: [], ...over };
}

function answers(input: TriageJobInput): Record<string, string> {
  return Object.fromEntries(triageJob(input).items.map((i) => [i.id, i.answer]));
}

/* ------------------------------------------------------------------- tests */

describe('cleanLog and paths', () => {
  it('drops the timestamp and the colour codes GitHub puts on every line', () => {
    const raw = '2026-12-16T20:21:46.3980584Z \u001b[31m     \u001b[31m×\u001b[31m keeps a patch\u001b[39m\r\n2026-12-16T20:21:46.4Z next';
    expect(cleanLog(raw)).toBe('     × keeps a patch\nnext');
  });

  it('turns a runner checkout path into a repository path', () => {
    expect(repoPath('/home/runner/work/core/core/packages/a/src/x.ts')).toBe('packages/a/src/x.ts');
    expect(repoPath('/Users/runner/work/core/core/src/x.ts')).toBe('src/x.ts');
    expect(repoPath('D:\\a\\core\\core\\src\\x.ts')).toBe('src/x.ts');
    expect(repoPath('./src/x.ts')).toBe('src/x.ts');
  });

  it('matches a path printed relative to a package only when one changed file fits', () => {
    const files = changed(['packages/a/src/x.ts', 'modified'], ['packages/b/src/y.ts', 'modified'], ['packages/c/src/y.ts', 'modified']);
    expect(changedFileFor('src/x.ts', files)?.path).toBe('packages/a/src/x.ts');
    expect(changedFileFor('src/y.ts', files)).toBeNull();
    expect(changedFileFor('x.ts', files)).toBeNull();
  });
});

describe('splitFailures', () => {
  it('reads each tsc error with its file and line, once, though GitHub prints it as an annotation', () => {
    const items = splitFailures(TSC_LOG);
    expect(items.map((i) => i.id)).toEqual([
      'packages/workspace/src/install-settings.ts:137 TS1161',
      'packages/workspace/src/install-settings.ts:139 TS1128',
      'packages/workspace/src/install-settings.ts:139 TS1161',
    ]);
    expect(items[0]).toMatchObject({ kind: 'compile', file: 'packages/workspace/src/install-settings.ts', line: 137 });
  });

  it('puts a pnpm package prefix in front of a path tsc printed relative to that package', () => {
    const [item] = splitFailures('packages/workspace typecheck: src/install-settings.ts(137,23): error TS1161: Unterminated regular expression literal.');
    expect(item?.file).toBe('packages/workspace/src/install-settings.ts');
  });

  it('reads a vitest test-file failure and a test failure, each with its own block', () => {
    const items = splitFailures(`${SANDBOX_LOG}\n${PULL_BLOCK}`);
    expect(items.map((i) => [i.kind, i.id])).toEqual([
      ['test', 'packages/workspace/test/docker.test.ts > DockerWorkspace'],
      ['test', 'packages/workspace/test/docker.test.ts > the sandbox cache location'],
      ['test_file', 'packages/repository/test/hostile-sandbox-docker.test.ts'],
    ]);
    expect(items[0]?.message).toMatch(/^EnvironmentFailure: Failed to build/);
    // The listing line that interleaved with the block is not part of it.
    expect(items[0]?.block).not.toContain('truncates retained output');
    expect(items[1]?.block).not.toContain('EnvironmentFailure');
  });

  it('ends a block at an annotation, so another failure printed by GitHub does not leak into it', () => {
    const log = [
      ' FAIL  packages/repository/test/false-blame.test.ts > fewer > not said',
      'AssertionError: expected { before: 10 } to be undefined',
      '##[error]TypeError: Cannot read properties of undefined (reading \'status\')',
      OAUTH_429,
    ].join('\n');
    const [item] = splitFailures(log);
    expect(item?.block).not.toContain('429');
  });

  it('reads the compile error an esbuild transform prints, as well as the test file that could not load', () => {
    const kinds = splitFailures(TRANSFORM_LOG).map((i) => [i.kind, i.file]);
    expect(kinds).toContainEqual(['test_file', 'packages/workspace/test/docker.test.ts']);
    expect(kinds).toContainEqual(['compile', 'packages/workspace/src/install-settings.ts']);
  });

  it('reads jest failures (hand-written in jest format; no real run used jest)', () => {
    const log = ['FAIL src/sum.test.js', '  ● math › adds', '', '    expect(received).toBe(expected) // Object.is equality', '      at Object.<anonymous> (src/sum.test.js:3:17)', '', 'Tests:       1 failed, 1 total'].join('\n');
    expect(splitFailures(log)).toMatchObject([{ kind: 'test', id: 'src/sum.test.js > math > adds', file: 'src/sum.test.js', line: 3 }]);
  });

  it('reads pytest failures and errors (hand-written in pytest format)', () => {
    const log = [
      '=========================== short test summary info ============================',
      'FAILED tests/test_math.py::test_add - assert 3 == 4',
      'ERROR tests/test_db.py::test_conn - ConnectionRefusedError: [Errno 111]',
    ].join('\n');
    expect(splitFailures(log).map((i) => [i.id, i.message])).toEqual([
      ['tests/test_math.py > test_add', 'assert 3 == 4'],
      ['tests/test_db.py > test_conn', 'ConnectionRefusedError: [Errno 111]'],
    ]);
  });

  it('reads node:test failures from TAP and from the spec reporter (hand-written)', () => {
    const tap = ['not ok 2 - adds', '  ---', "  location: '/w/test/a.test.js:3:1'", "  failureType: 'testCodeFailure'", "  error: 'Expected values to be strictly equal'", '  code: ERR_ASSERTION', '  ...'].join('\n');
    expect(splitFailures(tap)).toMatchObject([{ id: '/w/test/a.test.js > adds', line: 3 }]);
    const spec = ['✖ failing tests:', '', 'test at test/a.test.js:3:1', '✖ adds (1.1ms)', '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:'].join('\n');
    expect(splitFailures(spec)).toMatchObject([{ id: 'test/a.test.js > adds', file: 'test/a.test.js', line: 3 }]);
  });

  it('reads eslint problems with file and line (hand-written in eslint stylish format)', () => {
    const log = ['/home/runner/work/core/core/src/a.ts', '  12:5  error  Unexpected any  @typescript-eslint/no-explicit-any', ''].join('\n');
    expect(splitFailures(log)).toMatchObject([{ kind: 'lint', file: 'src/a.ts', line: 12 }]);
  });

  it('finds nothing in a log that names no failure', () => {
    expect(splitFailures('Run npm test\n##[error]Process completed with exit code 1.')).toEqual([]);
  });
});

describe('machineSignal', () => {
  it("uses the library's own log heuristics first", () => {
    expect(machineSignal(OAUTH_429)).toMatchObject({ kind: 'library', code: 'INFRASTRUCTURE_IN_LOG' });
    expect(machineSignal(DAEMON_BLOCK)).toMatchObject({ kind: 'library' });
  });

  it('knows a registry refusal the library does not', () => {
    expect(machineSignal('toomanyrequests: too many failed login attempts for username or IP address')).toMatchObject({ kind: 'registry' });
    expect(machineSignal('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?')).toMatchObject({ kind: 'registry' });
  });

  it('calls an image that failed to build an image signal, to be checked against the changed files', () => {
    expect(machineSignal(SANDBOX_LOG)).toMatchObject({ kind: 'image' });
  });

  it('does not take a source line that runs docker pull as proof that an image failed', () => {
    expect(machineSignal(PULL_BLOCK)).toBeNull();
  });

  it('ignores ENOTFOUND, "authentication required" and 429 when they are values inside an assertion diff', () => {
    const diff = [
      "AssertionError: expected 'getaddrinfo ENOTFOUND registry.npmjs.org' to equal 'ok'",
      '',
      '- Expected',
      '+ Received',
      '',
      '- ok',
      '+ getaddrinfo ENOTFOUND registry.npmjs.org',
      '',
    ].join('\n');
    expect(machineSignal(diff)).toBeNull();
    const jestDiff = ['expect(received).toBe(expected)', '', 'Expected: "authentication required"', 'Received: "429 Too Many Requests"', ''].join('\n');
    expect(machineSignal(jestDiff)).toBeNull();
    const vitestObject = ['AssertionError: expected { status: 429 } to deeply equal { status: 200 }', '', '- Expected:', '{ "status": 200 }', '', '+ Received:', '{ "message": "429 Too Many Requests", "error": "toomanyrequests" }', ''].join('\n');
    expect(machineSignal(vitestObject)).toBeNull();
  });

  it('ignores a code frame line that happens to name a refusal', () => {
    const frame = ["    41|   throw new Error('authentication required')", '       |         ^'].join('\n');
    expect(machineSignal(frame)).toBeNull();
  });

  it('says nothing about an ordinary assertion', () => {
    expect(machineSignal(UNIT_BLOCK)).toBeNull();
    expect(machineSignal(TYPE_ERROR_BLOCK)).toBeNull();
  });
});

describe('runtimeLines', () => {
  it('keeps what the failure printed and drops diffs, code frames, stack frames and the assertion summary', () => {
    expect(runtimeLines(DAEMON_BLOCK)).toContain('authentication required');
    expect(runtimeLines(UNIT_BLOCK)).not.toContain('toBeUndefined');
    expect(runtimeLines(UNIT_BLOCK)).not.toContain('false-blame.test.ts:188');
    expect(runtimeLines(UNIT_BLOCK)).not.toContain('expected { before');
  });
});

describe('failingStepLines', () => {
  it("returns the failing step's own lines, from its Run group to its error", () => {
    const log = ['##[group]Run npm ci', OAUTH_429, '##[endgroup]', '##[group]Run npm test', 'npm test', '##[error]Process completed with exit code 1.', 'Post job cleanup.'].join('\n');
    const own = failingStepLines(log);
    expect(own).toContain('Run npm test');
    expect(own).not.toContain('429');
  });
  it('answers null when the step cannot be told apart', () => {
    expect(failingStepLines('no groups here\n##[error]Process completed with exit code 1.')).toBeNull();
  });
});

describe('exercisedChange', () => {
  const host = splitFailures(DOCKER_HOST_MOUNTS_BLOCK)[0]!;
  it('finds a changed source file with the same name as the test', () => {
    expect(exercisedChange(host, changed(['packages/repository/src/host-mounts.ts', 'modified']))).toBe('packages/repository/src/host-mounts.ts');
  });
  it('finds the test file itself and a changed file in the stack', () => {
    expect(exercisedChange(host, changed(['packages/repository/test/host-mounts.test.ts', 'modified']))).toBe('packages/repository/test/host-mounts.test.ts');
    const sandbox = splitFailures(SANDBOX_LOG)[1]!;
    expect(exercisedChange(sandbox, changed(['packages/workspace/src/docker.ts', 'modified']))).toBe('packages/workspace/src/docker.ts');
  });
  it('answers null when nothing it exercises changed', () => {
    expect(exercisedChange(host, changed(['apps/cli/src/other.ts', 'modified']))).toBeNull();
  });
});

describe('imageDefinitionChanged', () => {
  const line = 'EnvironmentFailure: Failed to build the App sandbox image x from packages/workspace/Dockerfile';
  it('names the Dockerfile the line names, when the pull request changes it', () => {
    expect(imageDefinitionChanged(line, changed(['packages/workspace/Dockerfile', 'modified']))).toBe('packages/workspace/Dockerfile');
  });
  it('also names a changed source file that builds, names or pulls an image, so the image failure is not called the machine', () => {
    expect(imageDefinitionChanged(line, changed(['packages/workspace/src/docker.ts', 'modified']))).toBe('packages/workspace/src/docker.ts');
  });
  it('falls back to any image definition when the line names none, and to unknown without a file list', () => {
    expect(imageDefinitionChanged('failed to pull image', changed(['docker/compose.yml', 'modified']))).toBe('docker/compose.yml');
    expect(imageDefinitionChanged('failed to pull image', null)).not.toBeNull();
  });
  it('counts code that builds, names or pulls an image, unless its diff is known and does not touch images', () => {
    expect(imageDefinitionChanged(line, changed(['packages/workspace/src/docker.ts', 'modified']).map((c) => ({ ...c, patch: null })))).toBe('packages/workspace/src/docker.ts');
    expect(imageDefinitionChanged(line, [{ path: 'packages/workspace/src/docker.ts', status: 'modified', patch: "@@ -1 +1 @@\n-const TAG = 'a';\n+const IMAGE_TAG = 'app-sandbox:b';" }])).toBe('packages/workspace/src/docker.ts');
    expect(imageDefinitionChanged(line, [{ path: 'packages/workspace/test/docker.test.ts', status: 'modified', patch: '@@ -1 +1 @@\n-const n = 1;\n+const n = 2;' }])).toBeNull();
  });
});

describe('isOrdinaryAssertion', () => {
  it('accepts assertion failures of vitest, jest, pytest and node:assert', () => {
    expect(isOrdinaryAssertion('AssertionError: expected 1 to be +0', '')).toBe(true);
    expect(isOrdinaryAssertion('expect(received).toBe(expected)', '')).toBe(true);
    expect(isOrdinaryAssertion('assert 3 == 4', '')).toBe(true);
    expect(isOrdinaryAssertion("AssertionError [ERR_ASSERTION]: Expected values", '')).toBe(true);
  });
  it('refuses a crash and a timeout', () => {
    expect(isOrdinaryAssertion("TypeError: Cannot read properties of undefined (reading 'x')", '')).toBe(false);
    expect(isOrdinaryAssertion('Error: Test timed out in 5000ms.', '')).toBe(false);
  });
});

describe('readTestOutcomes', () => {
  it('reads passing files, skipped counts and failing items', () => {
    const o = readTestOutcomes(`${BASE_LOG}\n ✓ packages/workspace/test/docker.test.ts (84 tests | 67 skipped) 30ms\n${UNIT_BLOCK}`);
    expect(o.passedFiles.get('apps/cli/test/change.test.ts')).toEqual({ skipped: false });
    expect(o.passedFiles.get('packages/workspace/test/docker.test.ts')).toEqual({ skipped: true });
    expect(o.failedFiles.has('packages/repository/test/false-blame.test.ts')).toBe(true);
  });
});

describe('triageJob', () => {
  it('case A check: a compile error in a file the pull request adds is the change', () => {
    const t = triageJob(job(TSC_LOG, { steps: steps('Run pnpm typecheck'), changedFiles: changed(['packages/workspace/src/install-settings.ts', 'added']) }));
    expect(t.counts).toEqual({ machine: 0, change: 3, flaky: 0, already_failing: 0, cant_tell: 0 });
    expect(t.items[0]?.evidence).toContain('install-settings.ts(137,23): error TS1161');
  });

  it('a compile error in a file the pull request does not change is not called the change', () => {
    const t = triageJob(job(TSC_LOG, { steps: steps('Run pnpm typecheck') }));
    expect(t.counts.change).toBe(0);
    expect(t.counts.cant_tell).toBe(3);
  });

  it('case A sandbox: a test file that cannot load because of the change is the change', () => {
    const a = answers(job(TRANSFORM_LOG, { name: 'sandbox', changedFiles: changed(['packages/workspace/src/install-settings.ts', 'added']) }));
    expect(Object.values(a)).toEqual(['change', 'change']);
  });

  it('case C sandbox: an image that failed to build, with no Dockerfile changed, is the machine, and so is what follows from it', () => {
    const t = triageJob(job(SANDBOX_LOG, { name: 'sandbox' }));
    expect(t.counts).toEqual({ machine: 2, change: 0, flaky: 0, already_failing: 0, cant_tell: 0 });
    expect(t.items[1]?.reason).toContain('shared cause');
  });

  it('the same build failure is can\'t tell when the pull request changes that Dockerfile', () => {
    const t = triageJob(job(SANDBOX_LOG, { name: 'sandbox', changedFiles: changed(['packages/workspace/Dockerfile', 'modified']) }));
    expect(t.counts.machine).toBe(0);
    expect(t.counts.change).toBe(0);
    expect(t.items[0]?.reason).toContain('packages/workspace/Dockerfile');
  });

  it('the image fails while the pull request changes the code that builds it, so can\'t tell, never machine and never change', () => {
    const t = triageJob(job(SANDBOX_LOG, { name: 'sandbox', changedFiles: changed(['packages/workspace/src/docker.ts', 'modified']) }));
    expect(t.items.map((i) => i.answer)).toEqual(['cant_tell', 'cant_tell']);
    expect(t.items[0]?.reason).toContain('packages/workspace/src/docker.ts');
  });

  it('asymmetry: a refusal in the item and the error thrown in a changed file meet, so can\'t tell', () => {
    const log = [' FAIL  packages/x/test/a.test.ts > t', OAUTH_429, ' ❯ load packages/x/src/a.ts:9:3', '⎯⎯⎯⎯⎯⎯'].join('\n');
    const t = triageJob(job(log));
    expect(t.items[0]?.answer).toBe('cant_tell');
    expect(t.items[0]?.reason).toMatch(/machine signal .* and a change signal .* meet here/);
  });

  it('asymmetry: a compile error in a changed file next to a registry refusal is can\'t tell', () => {
    const log = [' FAIL  packages/workspace/test/a.test.ts [ packages/workspace/test/a.test.ts ]', 'Error: Transform failed with 1 error:', '/home/runner/work/core/core/packages/x/src/a.ts:3:1: ERROR: Unexpected "}"', OAUTH_429, '⎯⎯⎯⎯⎯⎯'].join('\n');
    const a = answers(job(log));
    expect(a['packages/workspace/test/a.test.ts']).toBe('cant_tell');
  });

  it('case D check: Docker tests with no registry, daemon or image line anywhere in the job are can\'t tell, not machine and not change', () => {
    const t = triageJob(job(`${PULL_BLOCK}\n${DOCKER_E2E_BLOCK}`));
    expect(t.items.map((i) => i.answer)).toEqual(['cant_tell', 'cant_tell']);
    expect(t.items[1]?.reason).toContain('needs Docker');
  });

  it('Docker tests with no line of their own are machine when the same job has the registry refusal and they exercise nothing changed', () => {
    const a = answers(job(`${PULL_BLOCK}\n${DOCKER_E2E_BLOCK}\n${DAEMON_BLOCK}`));
    expect(Object.values(a)).toEqual(['machine', 'machine', 'machine']);
  });

  it('case B check: a Docker test with no line of its own is can\'t tell when the pull request changes the source it exercises', () => {
    const log = `${DOCKER_HOST_MOUNTS_BLOCK}\n${DAEMON_BLOCK}`;
    const t = triageJob(job(log, { changedFiles: changed(['packages/repository/src/host-mounts.ts', 'modified']) }));
    const hostUser = t.items.find((i) => i.id.includes('the install container writes node_modules'));
    expect(hostUser?.answer).toBe('cant_tell');
    expect(hostUser?.reason).toContain('packages/repository/src/host-mounts.ts');
    // The other test prints the daemon's refusal itself: that is its own proof.
    expect(t.items.find((i) => i.id.includes('root container filled'))?.answer).toBe('machine');
  });

  it('case G check: the daemon refusing the registry login, in the test\'s own block, is the machine', () => {
    const t = triageJob(job(DAEMON_BLOCK));
    expect(t.items[0]).toMatchObject({ answer: 'machine' });
    expect(t.items[0]?.evidence).toContain('authentication required');
  });

  it('a Docker test with no Docker trouble anywhere in the job is neither machine nor change', () => {
    const a = answers(job(DOCKER_E2E_BLOCK));
    expect(Object.values(a)).toEqual(['cant_tell']);
  });

  it('case E check: a unit test in a file the pull request adds is the change, beside the Docker failures that are the machine', () => {
    const t = triageJob(job(`${PULL_BLOCK}\n${UNIT_BLOCK}\n${DAEMON_BLOCK}`, { changedFiles: changed(['packages/repository/test/false-blame.test.ts', 'added']) }));
    expect(t.counts).toEqual({ machine: 2, change: 1, flaky: 0, already_failing: 0, cant_tell: 0 });
    const unit = t.items.find((i) => i.answer === 'change');
    expect(unit?.reason).toContain('new in this pull request');
  });

  it('case F check: a test whose file passed on the base and now fails an assertion is the change', () => {
    const t = triageJob(job(CHANGE_TEST_BLOCK));
    expect(t.items[0]).toMatchObject({ answer: 'change' });
    expect(t.items[0]?.reason).toContain('passed in base run 1000000001');
  });

  it('a test that passed on the base but now crashes is can\'t tell, with the reason', () => {
    const t = triageJob(job(TYPE_ERROR_BLOCK));
    expect(t.items[0]).toMatchObject({ answer: 'cant_tell' });
    expect(t.items[0]?.reason).toContain('other than an ordinary assertion');
  });

  it('without a base run, an assertion failure is can\'t tell: a heuristic alone never says it was the change', () => {
    const t = triageJob(job(CHANGE_TEST_BLOCK, { base: null }));
    expect(t.items[0]).toMatchObject({ answer: 'cant_tell' });
    expect(t.items[0]?.reason).toContain('no base run');
  });

  it('a test file the base ran with some tests skipped does not count as having passed', () => {
    const t = triageJob(job(CHANGE_TEST_BLOCK, { base: { runId: 1, conclusion: 'success', log: ' ✓ apps/cli/test/change.test.ts (103 tests | 3 skipped) 2890ms' } }));
    expect(t.items[0]).toMatchObject({ answer: 'cant_tell' });
  });

  it('flaky when the same test passed in another run of the same commit and event', () => {
    const t = triageJob(job(CHANGE_TEST_BLOCK, { sameCommit: [{ runId: 7, conclusion: 'success', log: ' ✓ apps/cli/test/change.test.ts (103 tests) 2890ms' }] }));
    expect(t.items[0]).toMatchObject({ answer: 'flaky' });
    expect(t.items[0]?.reason).toContain('run 7 on the same commit');
  });

  it('not flaky when the other run skipped some of that file, or only says the job passed', () => {
    const skipped = triageJob(job(CHANGE_TEST_BLOCK, { sameCommit: [{ runId: 7, conclusion: 'success', log: ' ✓ apps/cli/test/change.test.ts (103 tests | 5 skipped) 2890ms' }] }));
    expect(skipped.items[0]?.answer).toBe('change');
    const bare = triageJob(job(CHANGE_TEST_BLOCK, { sameCommit: [{ runId: 7, conclusion: 'success', log: null }] }));
    expect(bare.items[0]?.answer).toBe('change');
  });

  it('"already failing" (not flaky) when the base run failed the same test', () => {
    const t = triageJob(job(CHANGE_TEST_BLOCK, { base: { runId: 9, conclusion: 'failure', log: CHANGE_TEST_BLOCK } }));
    expect(t.items[0]).toMatchObject({ answer: 'already_failing' });
    expect(t.items[0]?.reason).toContain('already failing before');
    expect(t.counts.already_failing).toBe(1);
  });

  const INSTALL_429 = ['##[group]Run npm ci', 'npm ci', OAUTH_429, '##[error]Process completed with exit code 1.'].join('\n');
  const INSTALL_ERESOLVE = ['##[group]Run npm ci', 'npm ci', 'npm ERR! code ERESOLVE', 'npm ERR! ERESOLVE could not resolve', '##[error]Process completed with exit code 1.'].join('\n');

  it('a failing setup step is the machine only when its own lines show a machine failure', () => {
    const t = triageJob(job(INSTALL_429, { steps: steps('npm ci') }));
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ answer: 'machine', kind: 'step' });
  });

  it('a failing setup step with no machine line of its own is can\'t tell, not machine by its name', () => {
    expect(triageJob(job(INSTALL_ERESOLVE, { steps: steps('npm ci') })).items[0]).toMatchObject({ answer: 'cant_tell', kind: 'step' });
  });

  it('a failing setup step is can\'t tell when the pull request changes package.json, a lockfile, .npmrc, .nvmrc or .github/', () => {
    for (const path of ['package.json', 'pnpm-lock.yaml', '.npmrc', '.nvmrc', '.github/workflows/ci.yml']) {
      const t = triageJob(job(INSTALL_429, { steps: steps('npm ci'), changedFiles: changed([path, 'modified']) }));
      expect(t.items[0]?.answer, path).toBe('cant_tell');
      expect(t.items[0]?.reason).toContain(path);
    }
  });

  it("a step with nothing more specific is judged on its own lines, never on another step's", () => {
    const log = ['##[group]Run npm ci', OAUTH_429, '##[endgroup]', '##[group]Run npm test', 'npm test', '##[error]Process completed with exit code 1.'].join('\n');
    expect(triageJob(job(log)).items[0]).toMatchObject({ answer: 'cant_tell', kind: 'step', id: 'Test' });
    const own = ['##[group]Run npm test', 'npm test', OAUTH_429, '##[error]Process completed with exit code 1.'].join('\n');
    expect(triageJob(job(own)).items[0]).toMatchObject({ answer: 'machine', kind: 'step' });
  });

  it('a step whose own lines cannot be found is can\'t tell', () => {
    expect(triageJob(job(`npm test\n${OAUTH_429}\n##[error]Process completed with exit code 1.`)).items[0]).toMatchObject({ answer: 'cant_tell', kind: 'step' });
  });

  it('keeps every piece of evidence to one bounded line', () => {
    const long = ` FAIL  a.test.ts > t\nAssertionError: expected ${'x'.repeat(500)}\u001b[2J to be y`;
    const [item] = triageJob(job(long)).items;
    expect(item?.evidence?.length).toBeLessThanOrEqual(200);
    expect(item?.evidence).not.toMatch(/[\u0000-\u001F]/);
  });

  it('counts every item exactly once', () => {
    const t = triageJob(job(`${PULL_BLOCK}\n${UNIT_BLOCK}\n${CHANGE_TEST_BLOCK}\n${TYPE_ERROR_BLOCK}`));
    const total = t.counts.machine + t.counts.change + t.counts.flaky + t.counts.already_failing + t.counts.cant_tell;
    expect(total).toBe(t.items.length);
    expect(t.items).toHaveLength(4);
  });
});

describe('foldIds', () => {
  const ids = (file: string, n: number) => Array.from({ length: n }, (_, i) => `${file} > case ${i + 1}`);
  it('keeps a short list as it is', () => {
    expect(foldIds(['a.test.ts > one', 'b.test.ts > two', 'c.test.ts'])).toEqual(['a.test.ts > one', 'b.test.ts > two', 'c.test.ts']);
  });
  it('folds a long list into its files with a count, the largest first, and says how many it left out', () => {
    const many = [...ids('apps/x/security.test.ts', 12), ...ids('apps/x/fix.test.ts', 9), ...ids('pkg/a-docker.test.ts', 2), 'pkg/b-docker.test.ts', 'pkg/c-docker.test.ts'];
    expect(foldIds(many)).toEqual([
      'apps/x/security.test.ts (12 tests)',
      'apps/x/fix.test.ts (9 tests)',
      'pkg/a-docker.test.ts (2 tests)',
      'and 2 more in 2 other files (--all lists every one)',
    ]);
  });
  it('counts every id once, so nothing is lost in the fold', () => {
    const many = [...ids('a.test.ts', 5), ...ids('b.test.ts', 4), ...ids('c.test.ts', 3), ...ids('d.test.ts', 2)];
    const folded = foldIds(many);
    const shown = folded.slice(0, 3).map((l) => Number(/\((\d+) tests?\)/.exec(l)?.[1] ?? 1)).reduce((a, b) => a + b, 0);
    expect(shown + Number(/and (\d+) more/.exec(folded[3] ?? '')?.[1] ?? 0)).toBe(many.length);
  });
  it('takes a whole-file id as its own file, and orders a tie by name the same way on every machine', () => {
    const many = ['b.test.ts', 'b.test.ts > one', 'a.test.ts > one', 'a.test.ts > two', 'c.test.ts > one'];
    expect(foldIds(many)).toEqual(['a.test.ts (2 tests)', 'b.test.ts (2 tests)', 'c.test.ts (1 test)']);
  });
  it('lists every id when asked for all', () => {
    const many = ids('a.test.ts', 10);
    expect(foldIds(many, { all: true })).toEqual(many);
  });
});
