/**
 * Triage of one failing job: for each thing that failed, was it the machine,
 * the change, a flaky test, or can this not be told?
 *
 * `ciVerdict()` answers a different question -- is a red MAINLINE run worth
 * attributing to the repository at all -- and says nothing useful about a
 * pull request, which it rejects as off-mainline before reading anything else.
 * This module is for the person looking at their own red pull request build.
 *
 * Pure, like the rest of `src`: it takes the log text, the job's steps, the
 * files the pull request changed and the same job's result on the base commit,
 * all fetched by the caller. `scripts/triage.mjs` is the caller that fetches
 * them with `gh`.
 *
 * The principle: an answer needs its proof in the item itself. When the
 * proof is not there, the answer is can't tell, with the reason, never
 * machine and never change.
 *
 * The rules, in the order they are applied to each failing item:
 *
 *   1. MACHINE when the item's own runtime lines (not an assertion's diff, not
 *      a code frame) carry a machine signal: one of the library's own layer 2
 *      rejections (`classifyFailureLog`), a registry or auth refusal (429,
 *      toomanyrequests, failed to fetch oauth token, pull access denied,
 *      ENOTFOUND, a Docker daemon not reachable), or a line saying an image
 *      failed to build or pull while the pull request changes no file that
 *      builds, names or pulls an image. A test that needs Docker (its file or
 *      title names Docker) with no such line of its own is machine only when
 *      the SAME job has a registry or image failure line AND the pull request
 *      changes no file the test exercises (the test file, a changed file in
 *      its stack, a source file of the same name); otherwise can't tell.
 *   2. CAN'T TELL when a machine signal and a change signal meet in one item.
 *      Never change. A change signal here is a compile error in a file the
 *      pull request changed, or the error being thrown from such a file.
 *   3. FLAKY only when the same item passed (not skipped) in another run of
 *      the same commit and event, so the same tree passed and failed.
 *   4. ALREADY FAILING when the base run failed the same item: it was failing
 *      before this change, on another commit.
 *   5. CHANGE for a compile or lint error in a file the pull request changed,
 *      or a test that passed in the base run's same job (or whose test file
 *      the pull request adds) failing with an ordinary assertion. Never for a
 *      test that needs Docker, which the machine can break without a line.
 *   6. CAN'T TELL otherwise, with the reason.
 *
 * A failing setup step (checkout, install, toolchain) is machine only when its
 * own lines show a machine signal and the pull request changes no manifest,
 * lockfile, version file or workflow; otherwise can't tell. A step with no
 * more specific failure is judged on its own lines only, never the whole log.
 *
 * A heuristic here never turns into a "your code" answer by itself: a change
 * answer needs a structural fact (a changed file at the error, or a base run
 * that passed the same test), and any machine signal blocks it.
 */

import { classifyFailingStep, classifyFailureLog, MAX_EVIDENCE_LENGTH } from './attribution.js';
import type { StepFacts } from './attribution.js';

export type TriageAnswer = 'machine' | 'change' | 'flaky' | 'already_failing' | 'cant_tell';

export const TRIAGE_ANSWERS: readonly TriageAnswer[] = ['machine', 'change', 'flaky', 'already_failing', 'cant_tell'];

/** A file the pull request touched, as GitHub's pull request files list gives it. */
export interface ChangedFile {
  readonly path: string;
  /** `added`, `modified`, `removed`, `renamed`, ... */
  readonly status: string;
  /** The unified diff GitHub gives for the file, when it gave one. */
  readonly patch?: string | null;
}

export type FailureKind = 'compile' | 'lint' | 'test' | 'test_file' | 'step';

/** One thing that failed in a job, split out of its log. */
export interface FailureItem {
  readonly kind: FailureKind;
  /** `file > describe > test`, `file`, `file:line TS1234`, or the step name. */
  readonly id: string;
  /** Repository-relative where it could be worked out. */
  readonly file: string | null;
  readonly line: number | null;
  /** The first line that says what went wrong. */
  readonly message: string | null;
  /** The text printed for this item, bounded. */
  readonly block: string;
}

/** What a log says passed and failed, for comparing one run with another. */
export interface TestOutcomes {
  /** Test files reported as passing, and whether some of their tests were skipped. */
  readonly passedFiles: ReadonlyMap<string, { readonly skipped: boolean }>;
  /** Test files reported with at least one failure. */
  readonly failedFiles: ReadonlySet<string>;
  /** Ids of failing items, as `splitFailures` names them. */
  readonly failedIds: ReadonlySet<string>;
}

/** The same job in another run: the base commit's, or another run of this commit. */
export interface OtherJobRun {
  readonly runId: number | string;
  readonly conclusion: string | null;
  /** The job log, when it was fetched. A job that passed needs none. */
  readonly log: string | null;
}

export interface TriageJobInput {
  readonly name: string;
  readonly steps: readonly StepFacts[];
  readonly log: string;
  /** Null when the changed files could not be read. */
  readonly changedFiles: readonly ChangedFile[] | null;
  /** The same job in the base run, or null when there is none to compare with. */
  readonly base: OtherJobRun | null;
  /** The same job in other runs or attempts of the same commit. */
  readonly sameCommit: readonly OtherJobRun[];
}

export interface TriagedItem {
  readonly answer: TriageAnswer;
  readonly kind: FailureKind;
  readonly id: string;
  readonly file: string | null;
  readonly line: number | null;
  /** The log line the answer rests on, one line, bounded. */
  readonly evidence: string | null;
  /** Why, in this module's own words. */
  readonly reason: string;
}

export interface JobTriage {
  readonly name: string;
  readonly counts: Readonly<Record<TriageAnswer, number>>;
  readonly items: readonly TriagedItem[];
}

/* ------------------------------------------------------------------------ */
/* Text helpers                                                             */
/* ------------------------------------------------------------------------ */

/** One line, control characters removed, bounded. Same rule as `quote()` in attribution.ts. */
export function oneLine(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  const flat = text.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat === '') return null;
  return flat.length <= MAX_EVIDENCE_LENGTH ? flat : `${flat.slice(0, MAX_EVIDENCE_LENGTH - 1)}\u2026`;
}

/**
 * A GitHub Actions job log made readable: colour codes and the timestamp at
 * the start of every line removed, CRLF made LF. `##[error]` and `##[group]`
 * markers are kept, because the splitter uses them.
 */
export function cleanLog(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\u001B\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/gm, '');
}

/**
 * A path as the repository knows it. Runner checkouts live under
 * `.../work/<repo>/<repo>/` on Linux and macOS and `X:\a\<repo>\<repo>\` on
 * Windows; that prefix and a leading `./` are dropped.
 */
export function repoPath(path: string): string {
  let p = path.replace(/\\/g, '/');
  p = p.replace(/^.*?\/work\/[^/]+\/[^/]+\//, '');
  p = p.replace(/^[A-Za-z]:\/a\/[^/]+\/[^/]+\//, '');
  p = p.replace(/^\.\//, '');
  return p;
}

/**
 * The changed file a path names, or null. An exact match first; then a path
 * printed relative to a package directory (`src/x.ts` for
 * `packages/a/src/x.ts`), accepted only when exactly one changed file fits.
 */
export function changedFileFor(path: string | null, changed: readonly ChangedFile[] | null): ChangedFile | null {
  if (path === null || changed === null) return null;
  const p = repoPath(path);
  const exact = changed.find((c) => c.path === p);
  if (exact !== undefined) return exact;
  if (!p.includes('/')) return null;
  const tail = changed.filter((c) => c.path.endsWith(`/${p}`) || p.endsWith(`/${c.path}`));
  return tail.length === 1 ? (tail[0] as ChangedFile) : null;
}

/* ------------------------------------------------------------------------ */
/* Splitting a log into failing items                                       */
/* ------------------------------------------------------------------------ */

const MAX_BLOCK_LINES = 60;

const TSC_ERROR =
  /^(?:##\[error\])?(?:(\S+) [\w:.-]+: )?([^\s()]+\.(?:[cm]?[jt]sx?|vue|svelte))\((\d+),(\d+)\): error (TS\d+): (.+)$/;
const ESBUILD_ERROR = /^(?:##\[error\])?(?:✘ \[ERROR\] )?(\S+\.[cm]?[jt]sx?):(\d+):(\d+): ERROR: (.+)$/;
const ESLINT_FILE = /^((?:\/|[\w.@-]+\/)\S*\.(?:[cm]?[jt]sx?|vue|svelte))$/;
const ESLINT_PROBLEM = /^\s+(\d+):(\d+)\s+error\s+(.+?)(?:\s{2,}(\S+))?$/;
const VITEST_FAIL = /^ ?FAIL\s+(\S+\.\w+)(?: \[ (\S+) \]| > (.+))$/;
const JEST_FAIL_FILE = /^\s*FAIL\s+(\S+\.\w+)\s*$/;
const JEST_TEST = /^\s+● (.+)$/;
const PYTEST_FAILED = /^(FAILED|ERROR) (\S+?)(?:::(\S+))?(?: - (.*))?$/;
const TAP_NOT_OK = /^\s*not ok \d+ - (.+)$/;
const NODE_SPEC_AT = /^\s*test at (\S+?):(\d+):\d+$/;
const NODE_SPEC_FAIL = /^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/;

/** Lines that end a vitest or jest failure block. */
function endsBlock(line: string): boolean {
  return (
    line.startsWith('##[') ||
    /^\s*⎯{3,}/.test(line) ||
    /^\s*(Test Files|Tests|Test Suites:)\s/.test(line) ||
    VITEST_FAIL.test(line) ||
    JEST_FAIL_FILE.test(line) ||
    JEST_TEST.test(line)
  );
}

/** Lines of the per-file listing that interleave with a block (stdout and stderr share the log). */
function isListingLine(line: string): boolean {
  return /^\s+[✓↓×]\s/.test(line) || /^ ❯ \S+ \(\d+ tests?\b/.test(line) || line.trim() === '';
}

function collectBlock(lines: readonly string[], from: number): string {
  const kept: string[] = [];
  for (let i = from; i < lines.length && kept.length < MAX_BLOCK_LINES; i++) {
    const line = lines[i] as string;
    if (endsBlock(line)) break;
    if (isListingLine(line)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/** The first line of a block that says what went wrong. */
function messageOf(block: string): string | null {
  for (const line of block.split('\n')) {
    const t = line.trim();
    if (t === '' || /^[-+] ?(Expected|Received)\b/.test(t) || t.startsWith('❯')) continue;
    return oneLine(t);
  }
  return null;
}

/** The first stack frame of a block: where the error was thrown. */
export function firstFrame(block: string): { file: string; line: number } | null {
  const patterns = [
    /❯ (?:\S+ )?(\S+?\.[cm]?[jt]sx?|\S+?\.py):(\d+)(?::\d+)?/,
    /\bat (?:.+? \()?(\S+?\.[cm]?[jt]sx?):(\d+):\d+\)?/,
    /File "([^"]+)", line (\d+)/,
  ];
  let best: { file: string; line: number; at: number } | null = null;
  for (const pattern of patterns) {
    const m = pattern.exec(block);
    if (m !== null && (best === null || m.index < best.at)) {
      best = { file: repoPath(m[1] as string), line: Number(m[2]), at: m.index };
    }
  }
  if (best === null || best.file.includes('node_modules/') || best.file.startsWith('node:')) {
    return best === null ? null : laterFrame(block);
  }
  return { file: best.file, line: best.line };
}

/** The first frame outside node_modules and Node's own modules. */
function laterFrame(block: string): { file: string; line: number } | null {
  for (const m of block.matchAll(/(?:❯ (?:\S+ )?|\bat (?:.+? \()?)(\S+?\.[cm]?[jt]sx?):(\d+)/g)) {
    const file = repoPath(m[1] as string);
    if (!file.includes('node_modules/') && !file.startsWith('node:')) return { file, line: Number(m[2]) };
  }
  return null;
}

/**
 * Every failing item in a job log: compile and lint errors with file:line,
 * each failing test or test file from vitest, jest, node:test or pytest.
 * Duplicates (the same error printed again as an annotation) are merged.
 * An empty list means the log names nothing more specific than a step.
 */
export function splitFailures(log: string): FailureItem[] {
  const lines = log.split('\n');
  const items = new Map<string, FailureItem>();
  const add = (item: FailureItem): void => {
    const had = items.get(item.id);
    if (had === undefined) {
      items.set(item.id, item);
    } else if (item.block !== '' && !had.block.includes(item.block)) {
      items.set(item.id, { ...had, block: `${had.block}\n${item.block}`.split('\n').slice(0, MAX_BLOCK_LINES * 2).join('\n') });
    }
  };

  let eslintFile: string | null = null;
  let jestFile: string | null = null;
  let nodeAt: { file: string; line: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;

    const tsc = TSC_ERROR.exec(line);
    if (tsc !== null) {
      const [, pkg, rawFile, ln, , code, msg] = tsc as unknown as [string, string | undefined, string, string, string, string, string];
      let file = repoPath(rawFile);
      if (pkg !== undefined && pkg.includes('/') && !file.startsWith(`${pkg}/`)) file = `${pkg}/${file}`;
      add({ kind: 'compile', id: `${file}:${ln} ${code}`, file, line: Number(ln), message: oneLine(`${code}: ${msg}`), block: line.replace(/^##\[error\]/, '') });
      continue;
    }

    const esb = ESBUILD_ERROR.exec(line);
    if (esb !== null) {
      const file = repoPath(esb[1] as string);
      add({ kind: 'compile', id: `${file}:${esb[2]} ${oneLine(esb[4]) ?? ''}`.trim(), file, line: Number(esb[2]), message: oneLine(esb[4]), block: line.replace(/^##\[error\]/, '') });
      continue;
    }

    const eslFile = ESLINT_FILE.exec(line);
    if (eslFile !== null) {
      eslintFile = repoPath(eslFile[1] as string);
      continue;
    }
    const esl = ESLINT_PROBLEM.exec(line);
    if (esl !== null && eslintFile !== null) {
      const rule = esl[4] ?? 'lint';
      add({ kind: 'lint', id: `${eslintFile}:${esl[1]} ${rule}`, file: eslintFile, line: Number(esl[1]), message: oneLine(`${esl[3]} (${rule})`), block: line });
      continue;
    }
    if (line.trim() === '') eslintFile = null;

    const vit = VITEST_FAIL.exec(line);
    if (vit !== null) {
      const file = repoPath(vit[1] as string);
      const block = collectBlock(lines, i + 1);
      const frame = firstFrame(block);
      if (vit[3] !== undefined) {
        add({ kind: 'test', id: `${file} > ${vit[3].trim()}`, file, line: frame?.file === file ? frame.line : null, message: messageOf(block), block });
      } else {
        add({ kind: 'test_file', id: file, file, line: null, message: messageOf(block), block });
      }
      continue;
    }

    const jf = JEST_FAIL_FILE.exec(line);
    if (jf !== null) {
      jestFile = repoPath(jf[1] as string);
      // A jest file with no `●` test under it is a file that failed to run.
      let j = i + 1;
      while (j < lines.length && (lines[j] as string).trim() === '') j++;
      if (j >= lines.length || !JEST_TEST.test(lines[j] as string)) {
        const block = collectBlock(lines, i + 1);
        add({ kind: 'test_file', id: jestFile, file: jestFile, line: null, message: messageOf(block), block });
      }
      continue;
    }
    const jt = JEST_TEST.exec(line);
    if (jt !== null && jestFile !== null) {
      const title = (jt[1] as string).trim();
      const block = collectBlock(lines, i + 1);
      if (title === 'Test suite failed to run') {
        add({ kind: 'test_file', id: jestFile, file: jestFile, line: null, message: messageOf(block), block });
      } else {
        const frame = firstFrame(block);
        add({ kind: 'test', id: `${jestFile} > ${title.replace(/ › /g, ' > ')}`, file: jestFile, line: frame?.file === jestFile ? frame.line : null, message: messageOf(block), block });
      }
      continue;
    }

    const py = PYTEST_FAILED.exec(line);
    if (py !== null && /\.py$/.test(py[2] as string)) {
      const file = repoPath(py[2] as string);
      const name = py[3];
      const block = name === undefined ? line : pytestSection(lines, name.replace(/::/g, '.')) ?? line;
      const message = oneLine(py[4] ?? null) ?? messageOf(block);
      if (name === undefined || py[1] === 'ERROR') {
        add({ kind: name === undefined ? 'test_file' : 'test', id: name === undefined ? file : `${file} > ${name.replace(/::/g, ' > ')}`, file, line: null, message, block });
      } else {
        add({ kind: 'test', id: `${file} > ${name.replace(/::/g, ' > ')}`, file, line: null, message, block });
      }
      continue;
    }

    const at = NODE_SPEC_AT.exec(line);
    if (at !== null) {
      nodeAt = { file: repoPath(at[1] as string), line: Number(at[2]) };
      continue;
    }
    const spec = NODE_SPEC_FAIL.exec(line);
    if (spec !== null && nodeAt !== null) {
      const block = collectBlock(lines, i + 1);
      add({ kind: 'test', id: `${nodeAt.file} > ${(spec[1] as string).trim()}`, file: nodeAt.file, line: nodeAt.line, message: messageOf(block), block });
      nodeAt = null;
      continue;
    }

    const tap = TAP_NOT_OK.exec(line);
    if (tap !== null) {
      const yaml: string[] = [];
      for (let j = i + 1; j < lines.length && /^\s{2,}/.test(lines[j] as string) && yaml.length < MAX_BLOCK_LINES; j++) yaml.push(lines[j] as string);
      const block = yaml.join('\n');
      const loc = /location: '?(\S+?):(\d+):\d+'?/.exec(block);
      const file = loc === null ? null : repoPath(loc[1] as string);
      const title = (tap[1] as string).replace(/\s+#.*$/, '').trim();
      // A TAP parent that fails only because a subtest failed says nothing new.
      if (/failureType: '?subtestsFailed/.test(block)) continue;
      const err = /error: [|>]?-?\s*'?(.+?)'?$/m.exec(block);
      add({ kind: 'test', id: file === null ? title : `${file} > ${title}`, file, line: loc === null ? null : Number(loc[2]), message: oneLine(err?.[1] ?? null), block });
    }
  }
  return [...items.values()];
}

/** The body of pytest's `____ name ____` section, if it printed one. */
function pytestSection(lines: readonly string[], name: string): string | null {
  const head = lines.findIndex((l) => /^_{3,} /.test(l) && / _{3,}$/.test(l) && l.replace(/^_+ | _+$/g, '').trim() === name);
  if (head === -1) return null;
  const kept: string[] = [];
  for (let i = head + 1; i < lines.length && kept.length < MAX_BLOCK_LINES; i++) {
    const l = lines[i] as string;
    if (/^_{3,} /.test(l) || /^={3,}/.test(l)) break;
    kept.push(l);
  }
  return kept.join('\n');
}

/* ------------------------------------------------------------------------ */
/* What another run of the same job says                                    */
/* ------------------------------------------------------------------------ */

/** Which test files passed and which items failed, read from a job log. */
export function readTestOutcomes(log: string): TestOutcomes {
  const passedFiles = new Map<string, { skipped: boolean }>();
  const failedFiles = new Set<string>();
  for (const line of log.split('\n')) {
    // vitest: ` ✓ path (12 tests | 3 skipped) 40ms`; jest: `PASS path`.
    const v = /^\s?([✓❯↓]) (\S+\.\w+) \((\d+) tests?(?: \| ([^)]*))?\)/.exec(line);
    if (v !== null) {
      const file = repoPath(v[2] as string);
      const extra = v[4] ?? '';
      if (v[1] === '✓') passedFiles.set(file, { skipped: /skipped|todo/.test(extra) });
      else if (/failed/.test(extra)) failedFiles.add(file);
      continue;
    }
    const jp = /^\s*PASS\s+(\S+\.\w+)\s*$/.exec(line);
    if (jp !== null) passedFiles.set(repoPath(jp[1] as string), { skipped: false });
  }
  const failedIds = new Set<string>();
  for (const item of splitFailures(log)) {
    failedIds.add(item.id);
    if (item.file !== null && (item.kind === 'test' || item.kind === 'test_file')) failedFiles.add(item.file);
  }
  return { passedFiles, failedFiles, failedIds };
}

/* ------------------------------------------------------------------------ */
/* Signals                                                                  */
/* ------------------------------------------------------------------------ */

/** Registry, network and daemon refusals: the machine, whatever the change. */
const REGISTRY_PATTERNS: readonly RegExp[] = [
  /toomanyrequests/i,
  /\b429 Too Many Requests\b/i,
  /failed to fetch oauth token/i,
  /pull access denied/i,
  /Error response from daemon:.*\b(authentication required|unauthorized|denied|toomanyrequests|timeout|no such host|TLS handshake)/i,
  /Cannot connect to the Docker daemon/i,
  /Is the docker daemon running/i,
  /error during connect:/i,
  /\bENOTFOUND\b/,
  /\bEAI_AGAIN\b/,
];

/** An image that failed to build or pull. Machine only if no image definition changed. */
const IMAGE_PATTERNS: readonly RegExp[] = [
  /failed to (?:build|pull)\b[^\n]*\bimage\b/i,
  /\bimage\b[^\n]*\bfailed to (?:build|pull)\b/i,
];

/** A file that defines a container image. */
const IMAGE_DEFINITION = /(^|\/)(Dockerfile[^/]*|[^/]*\.dockerfile|Containerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml|\.dockerignore)$/i;

function lineAt(text: string, index: number): string {
  const start = text.lastIndexOf('\n', index) + 1;
  const end = text.indexOf('\n', index);
  return text.slice(start, end === -1 ? undefined : end);
}

function firstMatch(text: string, patterns: readonly RegExp[]): string | null {
  for (const p of patterns) {
    const m = p.exec(text);
    if (m !== null) return lineAt(text, m.index);
  }
  return null;
}

const DIFF_HEADER = /^\s*(?:[-+] ?(?:Expected|Received)\b|(?:Expected|Received)(?: value)?:)/;

/**
 * The lines of a block that were printed by the failure itself at run time:
 * not an assertion's expected/received diff, not the assertion summary
 * (`expected X to be Y`), not a code frame with its line-number gutter, not a
 * stack frame. A value inside a diff that happens to read "ENOTFOUND" is data
 * the test compared, not a failure of the machine.
 */
export function runtimeLines(text: string): string {
  const kept: string[] = [];
  let inDiff = false;
  for (const line of text.split('\n')) {
    if (DIFF_HEADER.test(line)) {
      inDiff = true;
      continue;
    }
    if (inDiff) {
      if (line.trim() === '') inDiff = false;
      continue;
    }
    if (/^\s*\d+\s*\|/.test(line) || /^\s*\|/.test(line)) continue;
    if (/^\s*[-+](\s|$)/.test(line)) continue;
    if (/^\s*(❯|at)\s/.test(line)) continue;
    if (/\bexpected\b.*\bto\b/i.test(line) || /expect\(/.test(line)) continue;
    if (/^E\s+.*\bassert\b/.test(line)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

export interface MachineSignal {
  /** `library`: ci-verdict's own layer 2. `registry`: a refusal. `image`: an image that failed to build or pull. */
  readonly kind: 'library' | 'registry' | 'image';
  readonly line: string;
  /** For `library`, the reason code. */
  readonly code?: string;
}

/**
 * A machine signal in the runtime lines of a piece of log, or null. An image
 * failure is returned with kind `image`; whether it counts depends on the
 * changed files, which the caller checks with `imageDefinitionChanged`. A
 * source line that runs `docker pull` is not one: it says what the test did,
 * not that the image failed.
 */
export function machineSignal(text: string): MachineSignal | null {
  const runtime = runtimeLines(text);
  if (runtime.trim() === '') return null;
  const lib = classifyFailureLog(runtime);
  if (lib !== null) return { kind: 'library', line: lib.evidence ?? '', code: lib.reason };
  const reg = firstMatch(runtime, REGISTRY_PATTERNS);
  if (reg !== null) return { kind: 'registry', line: reg };
  const img = firstMatch(runtime, IMAGE_PATTERNS);
  if (img !== null) return { kind: 'image', line: img };
  return null;
}

/** Changed lines of a unified diff that have to do with building, naming or pulling an image. */
const IMAGE_CODE = /image|Dockerfile|Containerfile|\bdocker\b[^\n]*\b(?:build|pull|buildx|tag)\b|^\s*FROM\s/i;

function patchTouchesImages(patch: string): boolean {
  return patch
    .split('\n')
    .some((l) => /^[-+](?![-+]{2})/.test(l) && IMAGE_CODE.test(l.slice(1)));
}

/**
 * A changed file that defines, builds, names or pulls an image, or null when
 * the pull request changes none. Counted: any Dockerfile, Containerfile or
 * compose file (and the one the line names), and any other file whose path
 * names docker, a container or an image, unless its diff is known and touches
 * nothing about images. Unknown changed files answer a non-null placeholder,
 * because "nothing changed" cannot be shown.
 */
export function imageDefinitionChanged(line: string, changed: readonly ChangedFile[] | null): string | null {
  if (changed === null) return '(changed files unknown)';
  const named = /(\S*(?:Dockerfile|Containerfile)[\w./-]*)/.exec(line);
  if (named !== null) {
    const hit = changedFileFor(named[1] as string, changed);
    if (hit !== null) return hit.path;
  }
  const def = changed.find((c) => IMAGE_DEFINITION.test(c.path));
  if (def !== undefined) return def.path;
  const code = changed.find(
    (c) =>
      /docker|container|image/i.test(c.path) &&
      !/\.(md|txt|png|jpe?g|svg)$/i.test(c.path) &&
      (typeof c.patch !== 'string' || patchTouchesImages(c.patch)),
  );
  return code?.path ?? null;
}

/** An item that needs Docker to run, by its file or its title. */
function needsDocker(item: FailureItem): boolean {
  return /docker/i.test(item.id);
}

/** `a/b/host-mounts.test.ts` -> `host-mounts`. */
function stem(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base.replace(/\.(test|spec)(?=\.)/, '').replace(/\.[^.]+$/, '').replace(/^test_|_test$/, '');
}

/**
 * A changed file the test exercises, as far as the log and the names show:
 * the test file itself, any changed file in its stack, or a changed source
 * file with the test's own name (`host-mounts.ts` for `host-mounts.test.ts`).
 */
export function exercisedChange(f: FailureItem, changed: readonly ChangedFile[] | null): string | null {
  if (changed === null) return '(changed files unknown)';
  if (f.file !== null) {
    const own = changedFileFor(f.file, changed);
    if (own !== null) return own.path;
  }
  for (const m of f.block.matchAll(/(?:❯ (?:\S+ )?|\bat (?:.+? \()?|File ")([^\s"()]+?\.(?:[cm]?[jt]sx?|py)):\d+/g)) {
    const hit = changedFileFor(m[1] as string, changed);
    if (hit !== null) return hit.path;
  }
  if (f.file !== null) {
    const s = stem(f.file);
    const same = changed.find((c) => c.path !== f.file && stem(c.path) === s);
    if (same !== undefined) return same.path;
  }
  return null;
}

/** Files that decide what an install or setup step does. */
const SETUP_INPUT = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc(\.yml)?|bun\.lockb?|\.npmrc|\.nvmrc|\.node-version|\.tool-versions|requirements[^/]*\.txt|poetry\.lock|Pipfile(\.lock)?|pyproject\.toml|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?)$|^\.github\//;

/**
 * The failing step's own lines in a job log: from the `##[group]Run` line that
 * opens it to the `##[error]` that ends it. Null when they cannot be told
 * apart from the rest of the log.
 */
export function failingStepLines(log: string): string | null {
  const lines = log.split('\n');
  let end = lines.findIndex((l) => /^##\[error\]Process completed with exit code/.test(l));
  if (end === -1) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if ((lines[i] as string).startsWith('##[error]')) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) return null;
  for (let i = end; i >= 0; i--) {
    if (/^##\[group\]Run /.test(lines[i] as string)) return lines.slice(i, end + 1).join('\n');
  }
  return null;
}

/** A failure message that is an ordinary assertion, not a crash, a timeout or a type error. */
export function isOrdinaryAssertion(message: string | null, block: string): boolean {
  const text = `${message ?? ''}\n${block.split('\n').slice(0, 4).join('\n')}`;
  if (/\b(timed out|timeout)\b/i.test(message ?? '')) return false;
  return (
    /\bAssertionError\b/.test(text) ||
    /\bexpected\b.+\bto (?:be|equal|have|include|contain|match|throw|deeply|strictly|satisfy)\b/i.test(text) ||
    /expect\(received\)/.test(text) ||
    /^E\s+assert\b/m.test(text) ||
    /^\s*assert .+==/m.test(message ?? '') ||
    /ERR_ASSERTION/.test(text)
  );
}

/* ------------------------------------------------------------------------ */
/* The decision                                                             */
/* ------------------------------------------------------------------------ */

function item(f: FailureItem, answer: TriageAnswer, evidence: string | null, reason: string): TriagedItem {
  return { answer, kind: f.kind, id: f.id, file: f.file, line: f.line, evidence: oneLine(evidence), reason };
}

type BaseFact =
  | { readonly state: 'passed'; readonly how: string }
  | { readonly state: 'failed'; readonly how: string }
  | { readonly state: 'new'; readonly how: string }
  | { readonly state: 'unknown'; readonly how: string };

function baseFact(f: FailureItem, base: OtherJobRun | null, outcomes: TestOutcomes | null, changed: readonly ChangedFile[] | null): BaseFact {
  if (base === null) return { state: 'unknown', how: 'there is no base run to compare with' };
  const file = f.file;
  if (outcomes !== null) {
    if (outcomes.failedIds.has(f.id) || (f.kind === 'test_file' && file !== null && outcomes.failedFiles.has(file))) {
      return { state: 'failed', how: `it also failed in base run ${base.runId}, on the commit this pull request starts from` };
    }
    if (file !== null) {
      const p = outcomes.passedFiles.get(file);
      if (p !== undefined && !p.skipped) return { state: 'passed', how: `its file passed in base run ${base.runId}` };
      if (p !== undefined) return { state: 'unknown', how: `its file passed in base run ${base.runId} with some tests skipped, so this one may not have run` };
    }
  }
  if (file !== null && changedFileFor(file, changed)?.status === 'added') {
    return { state: 'new', how: 'its test file is new in this pull request' };
  }
  if (base.conclusion === 'success' && outcomes === null) {
    return { state: 'unknown', how: `base run ${base.runId} passed, but its log was not read` };
  }
  return { state: 'unknown', how: `it is not in the log of base run ${base.runId}` };
}

/**
 * Another run of the same commit and event in which this item passed. A job
 * that passed is not enough by itself: the test may have been skipped there,
 * so the log has to show its file passing with nothing skipped.
 */
function passedOnSameCommit(f: FailureItem, others: readonly { run: OtherJobRun; outcomes: TestOutcomes | null }[]): OtherJobRun | null {
  if (f.file === null) return null;
  for (const o of others) {
    if (o.outcomes === null) continue;
    const p = o.outcomes.passedFiles.get(f.file);
    if (p !== undefined && !p.skipped && !o.outcomes.failedIds.has(f.id) && !o.outcomes.failedFiles.has(f.file)) return o.run;
  }
  return null;
}

/** A compile error inside a block that points at a file the pull request changed. */
function compileInChanged(block: string, changed: readonly ChangedFile[] | null): string | null {
  for (const line of block.split('\n')) {
    const t = TSC_ERROR.exec(line.trim());
    const e = ESBUILD_ERROR.exec(line.trim());
    const file = t !== null ? (t[2] as string) : e !== null ? (e[1] as string) : null;
    if (file !== null && changedFileFor(file, changed) !== null) return line;
  }
  return null;
}

/**
 * Triage one failing job. Every item gets one answer, with the line it rests
 * on. Order of the rules is in the module docblock.
 */
export function triageJob(input: TriageJobInput): JobTriage {
  const changed = input.changedFiles;
  const failedStep = input.steps.find((s) => s.conclusion === 'failure') ?? null;
  const stepLines = failingStepLines(input.log);

  // A failing step that sets the job up (checkout, install, toolchain). Its name
  // is not proof: a pull request can break an install. Machine only on a
  // machine line in the step's own output, with no install input changed.
  const setup = classifyFailingStep(failedStep);
  if (setup !== null) {
    const f: FailureItem = { kind: 'step', id: failedStep?.name ?? input.name, file: null, line: null, message: null, block: '' };
    const input_ = changed === null ? '(changed files unknown)' : (changed.find((c) => SETUP_INPUT.test(c.path))?.path ?? null);
    const s = stepLines === null ? null : machineSignal(stepLines);
    if (input_ !== null) {
      return summarise(input.name, [item(f, 'cant_tell', s?.line ?? lastErrorLine(input.log), `a setup step failed, and this pull request changes ${input_}, which decides what that step does`)]);
    }
    if (s !== null && (s.kind !== 'image' || imageDefinitionChanged(s.line, changed) === null)) {
      return summarise(input.name, [item(f, 'machine', s.line, `a setup step failed, and its own lines show it: ${machineReason(s)}`)]);
    }
    return summarise(input.name, [item(f, 'cant_tell', lastErrorLine(input.log), stepLines === null ? 'a setup step failed, and its own lines could not be told apart in the log' : 'a setup step failed, and its own lines show no machine failure')]);
  }

  const failures = splitFailures(input.log);
  const baseOutcomes = input.base?.log ? readTestOutcomes(input.base.log) : null;
  const others = input.sameCommit.map((run) => ({ run, outcomes: run.log ? readTestOutcomes(run.log) : null }));

  // The same job's Docker trouble, for tests that need Docker but whose own text
  // shows only the consequence: a registry or daemon refusal anywhere in the
  // job's runtime lines, or an item's own image failure line when the pull
  // request changes nothing that builds, names or pulls an image.
  let jobDocker: string | null = firstMatch(runtimeLines(input.log), REGISTRY_PATTERNS.slice(0, 8));
  if (jobDocker === null) {
    for (const f of failures) {
      const s = machineSignal(f.block);
      if (s !== null && s.kind === 'image' && imageDefinitionChanged(s.line, changed) === null) {
        jobDocker = s.line;
        break;
      }
    }
  }

  if (failures.length === 0) {
    const f: FailureItem = { kind: 'step', id: failedStep?.name ?? input.name, file: null, line: null, message: lastErrorLine(input.log), block: '' };
    if (stepLines === null) {
      return summarise(input.name, [item(f, 'cant_tell', f.message, "the log names no failing test or compile error, and the failing step's own lines could not be told apart")]);
    }
    const s = machineSignal(stepLines);
    if (s !== null && (s.kind !== 'image' || imageDefinitionChanged(s.line, changed) === null)) {
      return summarise(input.name, [item(f, 'machine', s.line, `the failing step's own lines show it: ${machineReason(s)}`)]);
    }
    if (s !== null) {
      return summarise(input.name, [item(f, 'cant_tell', s.line, `an image failed to build or pull, and this pull request changes ${imageDefinitionChanged(s.line, changed)}, which builds, names or pulls one`)]);
    }
    return summarise(input.name, [item(f, 'cant_tell', f.message, 'the step failed and its own lines name no failing test, compile error or machine failure')]);
  }

  return summarise(input.name, failures.map((f) => decide(f, input, changed, baseOutcomes, others, jobDocker)));
}

function machineReason(s: MachineSignal): string {
  switch (s.kind) {
    case 'library':
      return `the log names a network, registry, runner or credential failure (ci-verdict ${s.code ?? 'INFRASTRUCTURE_IN_LOG'})`;
    case 'registry':
      return 'a registry, network or Docker daemon refused the runner';
    case 'image':
      return 'an image failed to build or pull, and this pull request changes no file that builds, names or pulls an image';
  }
}

function decide(
  f: FailureItem,
  input: TriageJobInput,
  changed: readonly ChangedFile[] | null,
  baseOutcomes: TestOutcomes | null,
  others: readonly { run: OtherJobRun; outcomes: TestOutcomes | null }[],
  jobDocker: string | null,
): TriagedItem {
  const own = machineSignal(f.block);
  let machine: { line: string; reason: string } | null = null;
  let imageBlocked: string | null = null;
  if (own !== null && own.kind === 'image') {
    const def = imageDefinitionChanged(own.line, changed);
    if (def === null) machine = { line: own.line, reason: machineReason(own) };
    else imageBlocked = def;
  } else if (own !== null) {
    machine = { line: own.line, reason: machineReason(own) };
  }

  // A test that needs Docker, with no machine line of its own.
  const docker = machine === null && imageBlocked === null && needsDocker(f);
  let dockerBlocked: string | null = null;
  if (docker && jobDocker !== null) {
    const touched = exercisedChange(f, changed);
    if (touched === null) {
      machine = { line: jobDocker, reason: 'it needs Docker, it has no failure line of its own, and in this same job Docker could not get its images (the line shown is that shared cause, not this test); this pull request changes no file it exercises' };
    } else {
      dockerBlocked = `it needs Docker and this job shows Docker could not get its images, but this pull request changes ${touched}, which it exercises, and its own lines do not say which broke it`;
    }
  }

  // Change signals.
  const compileHere = f.kind === 'compile' || f.kind === 'lint' ? (changedFileFor(f.file, changed) !== null ? f.block : null) : compileInChanged(f.block, changed);
  const frame = f.kind === 'test' || f.kind === 'test_file' ? firstFrame(f.block) : null;
  const thrownInChanged = frame !== null && changedFileFor(frame.file, changed) !== null ? `${frame.file}:${frame.line}` : null;
  const changeSignal = compileHere !== null ? `a compile error in a file this pull request changed` : thrownInChanged !== null ? `the error is thrown at ${thrownInChanged}, a file this pull request changed` : null;

  if (machine !== null && changeSignal !== null) {
    return item(f, 'cant_tell', machine.line, `a machine signal (${machine.reason}) and a change signal (${changeSignal}) meet here`);
  }
  if (machine !== null) return item(f, 'machine', machine.line, machine.reason);
  if (imageBlocked !== null) {
    return item(f, 'cant_tell', own?.line ?? null, `an image failed to build or pull, and this pull request changes ${imageBlocked}, which builds, names or pulls one`);
  }
  if (dockerBlocked !== null && compileHere === null) return item(f, 'cant_tell', f.message, dockerBlocked);

  const again = passedOnSameCommit(f, others);
  if (again !== null) return item(f, 'flaky', f.message, `it passed in run ${again.runId} on the same commit and event, so the same code both passed and failed`);

  const base = baseFact(f, input.base, baseOutcomes, changed);
  if (base.state === 'failed') return item(f, 'already_failing', f.message, `already failing before this change: ${base.how}`);

  if (f.kind === 'compile' || f.kind === 'lint') {
    if (compileHere !== null) return item(f, 'change', f.block, `a ${f.kind === 'lint' ? 'lint' : 'compile'} error in ${f.file ?? 'a file'}, which this pull request changes`);
    if (changed === null) return item(f, 'cant_tell', f.block, 'the changed files of this pull request could not be read');
    return item(f, 'cant_tell', f.block, `a ${f.kind === 'lint' ? 'lint' : 'compile'} error in a file this pull request does not change; ${base.how}`);
  }

  if (compileHere !== null) return item(f, 'change', compileHere, 'it fails to compile at a file this pull request changes');

  if (f.kind === 'step') return item(f, 'cant_tell', f.message, 'the step failed and its log names nothing more specific');

  if (docker) {
    return item(f, 'cant_tell', f.message, 'it needs Docker, and nothing in its own lines or in this job says whether Docker or the change broke it');
  }

  const assertion = isOrdinaryAssertion(f.message, f.block);
  if ((base.state === 'passed' || base.state === 'new') && assertion) {
    return item(f, 'change', f.message, `an ordinary assertion fails, with no machine signal, and ${base.how}`);
  }
  if (base.state === 'passed' || base.state === 'new') {
    return item(f, 'cant_tell', f.message, `${base.how}, but it fails with something other than an ordinary assertion`);
  }
  return item(f, 'cant_tell', f.message, `no machine signal, and nothing to compare with: ${base.how}`);
}

function lastErrorLine(log: string): string | null {
  const lines = log.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] as string;
    if (l.startsWith('##[error]') && !/Process completed with exit code/.test(l)) return oneLine(l.slice(9));
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if ((lines[i] as string).startsWith('##[error]')) {
      for (let j = i - 1; j >= 0; j--) {
        const t = (lines[j] as string).trim();
        if (t !== '' && !t.startsWith('##[')) return oneLine(t);
      }
    }
  }
  return null;
}

function summarise(name: string, items: readonly TriagedItem[]): JobTriage {
  const counts: Record<TriageAnswer, number> = { machine: 0, change: 0, flaky: 0, already_failing: 0, cant_tell: 0 };
  for (const i of items) counts[i.answer] += 1;
  return { name, counts, items };
}

/**
 * Shortens a long list of failing test names for a person to read. A list of
 * `max` names or fewer comes back as it is. A longer one becomes one line per
 * test file, with its count, the largest first, at most `max` of them, and one
 * last line that says how many were left out and how to see them all. Every
 * name is counted exactly once. `{ all: true }` returns the list unchanged.
 */
export function foldIds(ids: readonly string[], options: { all?: boolean; max?: number } = {}): string[] {
  const max = options.max ?? 3;
  if (options.all === true || ids.length <= max) return [...ids];
  const byFile = new Map<string, number>();
  for (const id of ids) {
    const file = id.split(' > ')[0] ?? id;
    byFile.set(file, (byFile.get(file) ?? 0) + 1);
  }
  const files = [...byFile.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const shown = files.slice(0, max);
  const rest = files.slice(max);
  const lines = shown.map(([file, n]) => `${file} (${n} ${n === 1 ? 'test' : 'tests'})`);
  if (rest.length > 0) {
    const left = rest.reduce((a, [, n]) => a + n, 0);
    lines.push(`and ${left} more in ${rest.length} other ${rest.length === 1 ? 'file' : 'files'} (--all lists every one)`);
  }
  return lines;
}
