/**
 * D-219 — post-run acceptance reporter (pure decision function + thin vitest Reporter adapter).
 *
 * The decision uses vitest's STRUCTURED run result (TestModule / TestCase objects handed to
 * `onTestRunEnd`, plus the Vitest state's module list), never console / stdout text, so a test that
 * prints fake "✓ tests/x.test.ts" lines cannot change the verdict. This reporter deliberately has
 * no `onUserConsoleLog` hook.
 *
 * Rejected (process.exitCode = 1, single summary line):
 *  - extra / missing / duplicate test modules versus the preflight-verified argument set,
 *  - any FAIL, SKIP, TODO or unfinished (pending / queued) test or module,
 *  - unhandled errors, an interrupted / failed run,
 *  - post-run integrity mismatch (files pinned by the preflight changed during the run).
 *
 * Only type imports from vitest (erased at runtime); no node: imports.
 */
import type { Reporter, TestModule, Vitest } from 'vitest/node';

export interface RunTestView {
  /** TestCase.result().state */
  state: string;
  /** TestCase.options.mode */
  mode: string;
}

export interface RunModuleView {
  moduleId: string;
  /** TestModule.state() */
  state: string;
  tests: RunTestView[];
}

export interface RunEvaluationInput {
  /** Absolute paths of the preflight-verified test files. */
  expected: readonly string[];
  modules: readonly RunModuleView[];
  unhandledErrors: number;
  /** TestRunEndReason: 'passed' | 'failed' | 'interrupted' */
  reason: string;
  integrity: { ok: boolean; mismatched: readonly string[] };
}

export interface RunEvaluation {
  accepted: boolean;
  reasons: string[];
  extra: string[];
  missing: string[];
  duplicates: string[];
  counts: { pass: number; fail: number; skip: number; todo: number; pending: number };
  moduleStates: Record<string, string>;
  summary: string;
}

function key(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+(?=[A-Za-z]:\/)/, '').toLowerCase();
}

export function evaluateRun(input: RunEvaluationInput): RunEvaluation {
  const reasons: string[] = [];
  const expected = new Map<string, string>();
  for (const e of input.expected) expected.set(key(e), e);
  const seen = new Map<string, number>();
  const moduleStates: Record<string, string> = {};
  const counts = { pass: 0, fail: 0, skip: 0, todo: 0, pending: 0 };
  for (const m of input.modules) {
    const k = key(m.moduleId);
    seen.set(k, (seen.get(k) ?? 0) + 1);
    moduleStates[m.moduleId] = m.state;
    for (const t of m.tests) {
      if (t.state === 'passed') counts.pass++;
      else if (t.state === 'failed') counts.fail++;
      else if (t.state === 'skipped') {
        if (t.mode === 'todo') counts.todo++;
        else counts.skip++;
      } else counts.pending++;
    }
  }
  const extra = [...seen.keys()].filter((k) => !expected.has(k));
  const missing = [...expected.keys()].filter((k) => !seen.has(k)).map((k) => expected.get(k)!);
  const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);

  if (input.expected.length === 0) reasons.push('empty expected set');
  if (extra.length) reasons.push(`extra modules: ${extra.length}`);
  if (missing.length) reasons.push(`missing modules: ${missing.length}`);
  if (duplicates.length) reasons.push(`duplicate modules: ${duplicates.length}`);
  const badModules = Object.entries(moduleStates).filter(([, s]) => s !== 'passed');
  if (badModules.length) reasons.push(`modules not passed: ${badModules.length}`);
  const emptyModules = input.modules.filter((m) => m.tests.length === 0);
  if (emptyModules.length) reasons.push(`modules without tests: ${emptyModules.length}`);
  if (counts.fail) reasons.push(`FAIL=${counts.fail}`);
  if (counts.skip) reasons.push(`SKIP=${counts.skip}`);
  if (counts.todo) reasons.push(`TODO=${counts.todo}`);
  if (counts.pending) reasons.push(`unfinished tests: ${counts.pending}`);
  if (input.unhandledErrors) reasons.push(`unhandled errors: ${input.unhandledErrors}`);
  if (input.reason !== 'passed') reasons.push(`run end reason: ${input.reason}`);
  if (!input.integrity.ok) reasons.push(`post-run integrity mismatch: ${input.integrity.mismatched.length}`);

  const accepted = reasons.length === 0;
  const summary =
    `ORACLY_ALLOWLIST_RUN ${accepted ? 'ACCEPTED' : 'REJECTED'}` +
    ` files=${seen.size}/${expected.size} PASS=${counts.pass} FAIL=${counts.fail} SKIP=${counts.skip} TODO=${counts.todo}` +
    ` extra=${extra.length} missing=${missing.length} dup=${duplicates.length} unhandled=${input.unhandledErrors}` +
    ` integrity=${input.integrity.ok ? 'OK' : 'MISMATCH'} reason=${input.reason}` +
    (accepted ? '' : ` | ${reasons.join('; ')}`);
  return { accepted, reasons, extra, missing, duplicates, counts, moduleStates, summary };
}

/** Converts a vitest TestModule into the plain view used by evaluateRun. */
export function viewOfModule(m: TestModule): RunModuleView {
  const tests: RunTestView[] = [];
  for (const t of m.children.allTests()) tests.push({ state: t.result().state, mode: t.options.mode });
  return { moduleId: m.moduleId, state: m.state(), tests };
}

export interface AllowlistRunReporterOptions {
  expected: readonly string[];
  recheck: () => { ok: boolean; mismatched: readonly string[] };
  write?: (line: string) => void;
  setExitCode?: (code: number) => void;
}

export class AllowlistRunReporter implements Reporter {
  private vitest: Vitest | undefined;
  private readonly opts: AllowlistRunReporterOptions;
  /** Last evaluation (for tests / diagnostics). */
  last: RunEvaluation | undefined;

  constructor(opts: AllowlistRunReporterOptions) {
    this.opts = opts;
  }

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>, unhandledErrors: ReadonlyArray<unknown>, reason: string): void {
    // Union of the modules handed to this hook and every module known to the Vitest state, so a
    // module that ran outside the reported specification list still counts as "extra".
    const views: RunModuleView[] = testModules.map(viewOfModule);
    const reported = new Set(views.map((v) => key(v.moduleId)));
    let stateModules: ReadonlyArray<TestModule> = [];
    try {
      const state = (this.vitest as unknown as { state?: { getTestModules?: () => ReadonlyArray<TestModule> } } | undefined)?.state;
      stateModules = state?.getTestModules?.() ?? [];
    } catch {
      stateModules = [];
    }
    for (const m of stateModules) if (!reported.has(key(m.moduleId))) views.push(viewOfModule(m));

    let integrity: { ok: boolean; mismatched: readonly string[] };
    try {
      integrity = this.opts.recheck();
    } catch {
      integrity = { ok: false, mismatched: ['<recheck failed>'] };
    }
    const ev = evaluateRun({
      expected: this.opts.expected,
      modules: views,
      unhandledErrors: unhandledErrors.length,
      reason,
      integrity,
    });
    this.last = ev;
    const write = this.opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));
    write(ev.summary);
    if (!ev.accepted) {
      for (const p of integrity.mismatched) write(`ORACLY_ALLOWLIST_RUN integrity-changed ${p}`);
      for (const p of ev.extra) write(`ORACLY_ALLOWLIST_RUN extra ${p}`);
      for (const p of ev.missing) write(`ORACLY_ALLOWLIST_RUN missing ${p}`);
      const setExit = this.opts.setExitCode ?? ((code: number) => (process.exitCode = code));
      setExit(1);
    }
  }
}
