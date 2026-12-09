/**
 * D-218 — test allowlist enforcement (pure module, no vitest dependency).
 *
 * (a) parseAllowlist      — explicit, verified file list; empty / wildcard / directory / `..` /
 *                            absolute / duplicate / banned-name entries are rejected (fail-closed).
 * (b) scanImportGraph     — transitive relative import graph from a test entry. A node whose PATH
 *                            matches a banned pattern (review-access, review/review-, scripts/, ...)
 *                            is reported and NEVER read. Non-literal dynamic import / require,
 *                            unresolvable relative imports and unparsable sources are reported as
 *                            "unverifiable" (fail-closed).
 * (c) verifyIntegrity     — SHA-256 of the allowlist and every listed file against expected values.
 * (d) checkRunSet         — the file set actually run (vitest default reporter output) compared
 *                            1:1 with the allowlist; PASS / FAIL / SKIP / TODO / EXIT reported separately.
 *                            D-219: TEXT based, so a test can forge lines with console.log; it is kept
 *                            for history only. The acceptance authority is tests/allowlist-run-reporter.ts
 *                            (structured TestModule objects, not text).
 * (e) D-219 preflight     — parseVitestArgv / checkTestEnvironment / runPreflight, called from
 *                            backend/vitest.config.ts while the config is evaluated, i.e. BEFORE vite
 *                            resolves plugins, before vitest initialises reporters, globalSetup, the
 *                            pool and any test module. Fixed SHA anchors live in vitest.config.ts, so
 *                            the manifest is never its own only source of trust.
 *
 * A file-name filter alone is NOT a security proof: (b) follows imports, mocks and dynamic loads.
 * Limits (documented, not hidden): runtime-computed module loading that does not use import / require
 * syntax (e.g. a module path passed through a non-literal helper) can only be caught by the
 * non-literal / eval / Function / createRequire / worker / vm rules below; anything else that
 * cannot be parsed is reported as unverifiable instead of clean.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** File system view so the scanner can run on in-memory fixtures in negative tests. */
export interface SourceView {
  isFile(absPosixPath: string): boolean;
  read(absPosixPath: string): string;
}

export const nodeSourceView: SourceView = {
  isFile(p) {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  },
  read(p) {
    return readFileSync(p, 'utf8');
  },
};

/** Banned PATH patterns (matched on specifier and on the resolved path; banned nodes are never read). */
export const BANNED_PATH_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /review[-_]?access/i, label: 'review-access' },
  { re: /(^|\/)review\/review-/i, label: 'review/review-' },
  { re: /(^|\/)scripts\//i, label: 'scripts/' },
  { re: /(^|\/)tool\//i, label: 'tool/' },
  { re: /(^|\/)\.env(\.|$)/i, label: '.env' },
  { re: /child_process/i, label: 'child_process' },
  { re: /(^|\/)GIZLI(_|\/|$)/, label: 'GIZLI' },
];

/**
 * D-219 P2-3: banned patterns for STRING / TEMPLATE LITERAL text of every scanned node (a path held
 * in a string can be read with fs or loaded indirectly). A match is FORBIDDEN. Limit: text split
 * across concatenations (`'review' + '-access'`) is not reassembled.
 */
export const STRING_BANNED_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  // review-access only when the string is PATH-SHAPED (has a separator or a source / data file
  // extension). D-219 decision point: an identifier-like label (no path) is not a path pattern;
  // the strict variant (any occurrence) made 15 of the 34 allowlisted files FORBIDDEN via
  // src/reading/reading-credit-ledger.ts (5 non-path occurrences, content not read).
  { re: /review[-_]?access(?=[^]*[/\\]|[^]*\.(m|c)?[jt]sx?$|[^]*\.(json|txt|md)$)|[/\\][^]*review[-_]?access/i, label: 'review-access' },
  { re: /(^|\/)review\/review-/i, label: 'review/review-' },
  { re: /(^|\/)scripts\//i, label: 'scripts/' },
  { re: /(^|\/)\.env(\.|$)/i, label: '.env' },
  { re: /(^|\/)GIZLI(_|\/|$)/, label: 'GIZLI' },
  { re: /child_process/i, label: 'child_process' },
];

/** D-219 P2-3: tooling packages whose RUNTIME import (not `import type`) can load / compile code. */
export function isRuntimeLoaderPackage(spec: string): boolean {
  if (spec.startsWith('vitest/')) return true; // `vitest` itself is the test API and stays allowed
  const pkg = spec.split('/')[0];
  return pkg === 'tsx' || pkg === 'typescript' || /^vite-node/.test(pkg);
}

/** Banned test-name fragments for allowlist entries (D-217 rule + D-218 §1). */
export const BANNED_NAME_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /review[-_]?access/i, label: 'review-access' },
  { re: /e2e/i, label: 'e2e' },
  { re: /ai_proxy/i, label: 'ai_proxy' },
  { re: /live-eval/i, label: 'live-eval' },
  { re: /\.env/i, label: '.env' },
  { re: /scripts/i, label: 'scripts' },
];

function bannedLabel(text: string, patterns: ReadonlyArray<{ re: RegExp; label: string }>): string | null {
  const t = toPosix(text);
  for (const p of patterns) if (p.re.test(t)) return p.label;
  return null;
}

// ---------------------------------------------------------------------------------------------
// (a) Allowlist parsing
// ---------------------------------------------------------------------------------------------

export const ALLOWLIST_ENTRY_RE = /^tests\/[A-Za-z0-9._-]+\.test\.ts$/;
/** D-221 — emulator suite entries live in backend/emulator (separate list, separate config). */
export const EMULATOR_ENTRY_RE = /^emulator\/[A-Za-z0-9._-]+\.test\.ts$/;

/** D-221 — which test directory a list / argv belongs to. The two never mix. */
export type TestSuiteDir = 'tests' | 'emulator';

function entryReFor(dir: TestSuiteDir): RegExp {
  return dir === 'emulator' ? EMULATOR_ENTRY_RE : ALLOWLIST_ENTRY_RE;
}

export interface AllowlistResult {
  ok: boolean;
  entries: string[];
  errors: string[];
}

export function parseAllowlist(text: string, dir: TestSuiteDir = 'tests'): AllowlistResult {
  const entryRe = entryReFor(dir);
  const errors: string[] = [];
  const entries: string[] = [];
  const seen = new Set<string>();
  if (typeof text !== 'string') return { ok: false, entries: [], errors: ['allowlist is not text'] };
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    if (raw.startsWith('#')) return;
    if (raw.trim() === '') {
      if (raw.length > 0) errors.push(`line ${lineNo}: whitespace-only line`);
      return;
    }
    if (raw !== raw.trim()) {
      errors.push(`line ${lineNo}: leading/trailing whitespace`);
      return;
    }
    const line = raw;
    if (/[*?[\]{}]/.test(line)) errors.push(`line ${lineNo}: wildcard / glob character`);
    else if (line.includes('..')) errors.push(`line ${lineNo}: '..' path segment`);
    else if (/^([A-Za-z]:|\/|\\)/.test(line)) errors.push(`line ${lineNo}: absolute path`);
    else if (line.includes('\\')) errors.push(`line ${lineNo}: backslash path`);
    else if (/\s/.test(line)) errors.push(`line ${lineNo}: whitespace inside entry`);
    else if (line.endsWith('/') || !line.endsWith('.test.ts')) errors.push(`line ${lineNo}: not a single .test.ts file (directory / other)`);
    else if (!entryRe.test(line)) errors.push(`line ${lineNo}: entry must match ${dir}/<name>.test.ts (no sub-directory)`);
    else {
      const banned = bannedLabel(line, BANNED_NAME_PATTERNS);
      if (banned) errors.push(`line ${lineNo}: banned name fragment '${banned}'`);
      else if (seen.has(line.toLowerCase())) errors.push(`line ${lineNo}: duplicate entry`);
      else {
        seen.add(line.toLowerCase());
        entries.push(line);
      }
    }
  });
  if (entries.length === 0 && errors.length === 0) errors.push('empty allowlist');
  if (entries.length === 0 && !errors.includes('empty allowlist')) errors.push('empty allowlist');
  return { ok: errors.length === 0, entries: errors.length === 0 ? entries : [], errors };
}

// ---------------------------------------------------------------------------------------------
// Lexer: strips comments, replaces string / template / regex literals with placeholders so that
// import detection never matches text inside literals or comments. Any unterminated construct is
// a lexing error (the source is then "unverifiable").
// ---------------------------------------------------------------------------------------------

export interface LexResult {
  skeleton: string;
  strings: string[];
  templateTexts: string[];
  error: string | null;
  /**
   * D-219 P3: regex-vs-division decisions that a lexical heuristic cannot settle AND where the
   * other reading could hide code (fail-closed → the source is reported as unverifiable).
   */
  ambiguities: string[];
}

/** Reserved words after which a `/` starts a regex literal (unless used as a property name: `obj.return / 2`). */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'case', 'do', 'else', 'in', 'new', 'delete', 'void', 'throw', 'instanceof',
]);
/** Contextual keywords that may also be plain identifiers (`const of = 4; of / 2`) → ambiguous. */
const CONTEXTUAL_REGEX_KEYWORDS = new Set(['of', 'yield', 'await']);
/**
 * Words that must not be hidden inside an ambiguous regex literal: if the `/…/` stretch were really
 * code (division reading), these could load or evaluate code.
 */
const RISKY_HIDDEN_RE =
  /\b(import|require|eval|Function|getBuiltinModule|globalThis|global|process|module|constructor|Reflect|vi)\b|(^|[^\w$])__(vite_ssr|vitest)_/;

class LexError extends Error {}

export function lexSource(src: string): LexResult {
  const s = src;
  const out: string[] = [];
  const strings: string[] = [];
  /** literal text of templates WITH substitutions (`a${x}b` → 'ab'); scanned for banned paths. */
  const templateTexts: string[] = [];
  const ambiguities: string[] = [];
  let i = 0;
  // prevKind: what the last significant token was, for regex-vs-division decisions.
  let prevKind: 'start' | 'ident' | 'closer' | 'punct' = 'start';
  /** last complete identifier / keyword (kept across whitespace: `return /x/`). */
  let word = '';
  /** the current word directly follows `.` (`obj.return`) → it is a property name, not a keyword. */
  let wordAfterDot = false;
  /** last two significant (non-whitespace) characters and whether they were adjacent. */
  let lastSig = '';
  let prevSig = '';
  let sigAdjacent = false;
  let spaced = false;

  const isIdent = (c: string) => /[A-Za-z0-9_$]/.test(c);

  const markSpace = () => {
    spaced = true;
  };

  const noteSig = (c: string) => {
    prevSig = lastSig;
    sigAdjacent = !spaced;
    lastSig = c;
    spaced = false;
  };

  const emit = (c: string) => {
    out.push(c);
    if (/\s/.test(c)) {
      markSpace();
      return;
    }
    if (isIdent(c)) {
      if (prevKind === 'ident' && !spaced) word += c;
      else {
        word = c;
        wordAfterDot = lastSig === '.';
      }
      prevKind = 'ident';
    } else {
      prevKind = c === ')' || c === ']' || c === '}' ? 'closer' : 'punct';
    }
    noteSig(c);
  };

  const LITERAL_SIG = '\u0001';

  const pushString = (text: string) => {
    strings.push(text);
    out.push(`"S${strings.length - 1}"`);
    prevKind = 'closer';
    word = '';
    noteSig(LITERAL_SIG);
  };

  const readQuoted = (q: string) => {
    i++;
    let text = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '\\') {
        text += s.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === '\n' || c === '\r') throw new LexError('unterminated string literal');
      if (c === q) {
        i++;
        pushString(text);
        return;
      }
      text += c;
      i++;
    }
    throw new LexError('unterminated string literal');
  };

  /** Scans a regex literal starting at `start` (the opening `/`); returns body + end index, or null. */
  const probeRegex = (start: number): { body: string; end: number } | null => {
    let j = start + 1;
    let inClass = false;
    while (j < s.length) {
      const c = s[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '\n' || c === '\r') return null;
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) {
        const body = s.slice(start + 1, j);
        j++;
        while (j < s.length && /[A-Za-z]/.test(s[j])) j++;
        return { body, end: j };
      }
      j++;
    }
    return null;
  };

  const readRegex = (ambiguous: boolean) => {
    const r = probeRegex(i);
    if (!r) throw new LexError('unterminated regex literal');
    if (ambiguous && RISKY_HIDDEN_RE.test(r.body)) {
      ambiguities.push('ambiguous regex literal could hide code (division reading)');
    }
    i = r.end;
    out.push(' R ');
    prevKind = 'closer';
    word = '';
    noteSig(LITERAL_SIG);
  };

  /**
   * Regex-vs-division decision. `ambiguous` marks the cases a lexical heuristic cannot settle;
   * they are then checked fail-closed (see readRegex / the division branch in code()).
   */
  const slashDecision = (): { regex: boolean; ambiguous: boolean } => {
    if (prevKind === 'start') return { regex: true, ambiguous: false };
    if (prevKind === 'punct') {
      // postfix `x++ / 2`, `x-- / 2` (a prefix ++/-- cannot apply to a regex literal)
      if (sigAdjacent && ((lastSig === '+' && prevSig === '+') || (lastSig === '-' && prevSig === '-'))) {
        return { regex: false, ambiguous: false };
      }
      // TS non-null `x! / 2` vs `!/re/.test(s)`
      if (lastSig === '!') return { regex: true, ambiguous: true };
      // TS generic close `f<T> / 2`-like vs comparison `a > /re/`; `=>` is certain
      if (lastSig === '>' && !(prevSig === '=' && sigAdjacent)) return { regex: true, ambiguous: true };
      return { regex: true, ambiguous: false };
    }
    if (prevKind === 'ident') {
      if (wordAfterDot) return { regex: false, ambiguous: false }; // obj.return / 2
      if (CONTEXTUAL_REGEX_KEYWORDS.has(word)) return { regex: true, ambiguous: true };
      if (REGEX_PRECEDING_KEYWORDS.has(word)) return { regex: true, ambiguous: false };
      return { regex: false, ambiguous: false };
    }
    // closer: `)` `}` may end a statement head / block (then `/` starts a regex) → ambiguous
    if (lastSig === ')' || lastSig === '}') return { regex: false, ambiguous: true };
    return { regex: false, ambiguous: false }; // `]` or literal → division
  };

  const readTemplate = () => {
    i++;
    let text = '';
    let hasSubs = false;
    while (i < s.length) {
      const c = s[i];
      if (c === '\\') {
        text += s.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === '`') {
        i++;
        if (hasSubs) {
          templateTexts.push(text);
          out.push(' TPLEND ');
          prevKind = 'closer';
          word = '';
          noteSig(LITERAL_SIG);
        } else pushString(text);
        return;
      }
      if (c === '$' && s[i + 1] === '{') {
        if (!hasSubs) out.push(' TPL( ');
        hasSubs = true;
        i += 2;
        prevKind = 'punct';
        word = '';
        noteSig('{');
        code(true);
        if (s[i] !== '}') throw new LexError('unterminated template expression');
        i++;
        out.push(' , ');
        continue;
      }
      text += c;
      i++;
    }
    throw new LexError('unterminated template literal');
  };

  const code = (untilBrace: boolean) => {
    let depth = 0;
    while (i < s.length) {
      const c = s[i];
      const n = s[i + 1];
      if (c === '/' && n === '/') {
        while (i < s.length && s[i] !== '\n') i++;
        out.push(' ');
        markSpace();
        continue;
      }
      if (c === '/' && n === '*') {
        const end = s.indexOf('*/', i + 2);
        if (end < 0) throw new LexError('unterminated block comment');
        i = end + 2;
        out.push(' ');
        markSpace();
        continue;
      }
      if (c === "'" || c === '"') {
        readQuoted(c);
        continue;
      }
      if (c === '`') {
        readTemplate();
        continue;
      }
      if (c === '/') {
        const d = slashDecision();
        if (d.regex) readRegex(d.ambiguous);
        else {
          if (d.ambiguous) {
            // Division chosen after `)` / `}`. If the regex reading is possible and its body holds a
            // quote, backtick or slash, the division reading could open a fake string / comment that
            // hides the real code after the regex → fail-closed.
            const r = probeRegex(i);
            if (r && /['"`/]/.test(r.body)) ambiguities.push('ambiguous "/" after ")" or "}" (regex reading with quote / slash)');
          }
          emit(c);
          i++;
        }
        continue;
      }
      if (c === '{') depth++;
      if (c === '}') {
        if (untilBrace && depth === 0) return;
        depth--;
      }
      emit(c);
      i++;
    }
    if (untilBrace) throw new LexError('unterminated template expression');
  };

  try {
    // Shebang line is a comment.
    if (s.startsWith('#!')) {
      while (i < s.length && s[i] !== '\n') i++;
    }
    code(false);
    return { skeleton: out.join(''), strings, templateTexts, error: null, ambiguities };
  } catch (e) {
    return { skeleton: out.join(''), strings, templateTexts, error: e instanceof LexError ? e.message : 'lexer failure', ambiguities };
  }
}

// ---------------------------------------------------------------------------------------------
// Module reference extraction (on the skeleton)
// ---------------------------------------------------------------------------------------------

export type RefKind = 'static-import' | 'type-import' | 'side-effect-import' | 're-export' | 'dynamic-import' | 'require' | 'vi-mock';

export interface ModuleRef {
  kind: RefKind;
  spec: string;
}

export interface ExtractResult {
  refs: ModuleRef[];
  /** Constructs whose target cannot be determined statically (fail-closed → unverifiable). */
  unverifiable: string[];
  /** fs usage markers for isolation review. */
  fsWrite: boolean;
  fsRead: boolean;
  /** D-219 P2-3: labels of STRING_BANNED_PATTERNS found in string / template literal text. */
  bannedStrings: string[];
}

const STR = '"S(\\d+)"';

export function extractModuleRefs(src: string): ExtractResult {
  const lex = lexSource(src);
  const unverifiable: string[] = [];
  const refs: ModuleRef[] = [];
  if (lex.error) {
    return { refs, unverifiable: [`unparsable source (${lex.error})`], fsWrite: false, fsRead: false, bannedStrings: [] };
  }
  const sk = lex.skeleton;
  const str = (n: string) => lex.strings[Number(n)];

  const bannedStrings: string[] = [];

  const covered: Array<[number, number]> = [];
  const add = (kind: RefKind, spec: string) => refs.push({ kind, spec });

  // Static imports: import x from "S" / import {a, type b} from "S" / import * as n from "S" / import type ...
  // `import type …` (whole statement type-only, erased at runtime) is recorded as 'type-import'.
  const staticRe = new RegExp(`\\bimport\\s+(?:type\\s+)?[\\w$*{}\\s,]+?\\s*from\\s*${STR}`, 'g');
  for (const m of sk.matchAll(staticRe)) {
    add(/^import\s+type\s+(?!from\b)/.test(m[0]) ? 'type-import' : 'static-import', str(m[1]));
    covered.push([m.index!, m.index! + m[0].length]);
  }
  const sideRe = new RegExp(`\\bimport\\s*${STR}`, 'g');
  for (const m of sk.matchAll(sideRe)) {
    add('side-effect-import', str(m[1]));
    covered.push([m.index!, m.index! + m[0].length]);
  }
  const reExportRe = new RegExp(`\\bexport\\s+(?:type\\s+)?(?:\\*(?:\\s+as\\s+[\\w$]+)?|\\{[^}]*\\})\\s*from\\s*${STR}`, 'g');
  for (const m of sk.matchAll(reExportRe)) {
    add(/^export\s+type\s/.test(m[0]) ? 'type-import' : 're-export', str(m[1]));
    covered.push([m.index!, m.index! + m[0].length]);
  }
  const isCovered = (pos: number) => covered.some(([a, b]) => pos >= a && pos < b);

  // Every `from "S"` must belong to a recognised import / export statement.
  for (const m of sk.matchAll(new RegExp(`\\bfrom\\s*${STR}`, 'g'))) {
    if (!isCovered(m.index!)) unverifiable.push(`unrecognised from-clause for '${str(m[1])}'`);
  }

  // Every `import` keyword must be a recognised static import, import(...), or import.meta.
  for (const m of sk.matchAll(/(^|[^.\w$])import\b(?!\s*[:=])/g)) {
    const pos = m.index! + m[1].length;
    const rest = sk.slice(pos + 'import'.length);
    if (/^\s*\(/.test(rest)) {
      const lit = new RegExp(`^\\s*\\(\\s*${STR}\\s*[,)]`).exec(rest);
      if (lit) add('dynamic-import', str(lit[1]));
      else unverifiable.push('dynamic import with non-literal specifier');
      continue;
    }
    if (/^\s*\.\s*meta\b/.test(rest)) {
      if (/^\s*\.\s*meta\s*\.\s*glob/.test(rest)) unverifiable.push('import.meta.glob');
      continue;
    }
    if (!isCovered(pos)) unverifiable.push('unrecognised import statement');
  }

  // require(...)
  for (const m of sk.matchAll(/(^|[^.\w$])require\s*\(/g)) {
    const rest = sk.slice(m.index! + m[0].length);
    const lit = new RegExp(`^\\s*${STR}\\s*\\)`).exec(rest);
    if (lit) add('require', str(lit[1]));
    else unverifiable.push('require with non-literal specifier');
  }

  // vi.mock / vi.doMock / vi.unmock / vi.doUnmock / vi.importActual / vi.importMock
  const viRe = /\bvi\s*\.\s*(mock|doMock|unmock|doUnmock|importActual|importMock)\s*(?:<(?:[^<>()]|\([^()]*\)|<[^<>]*>)*>)?\s*\(/g;
  for (const m of sk.matchAll(viRe)) {
    const rest = sk.slice(m.index! + m[0].length);
    const lit = new RegExp(`^\\s*${STR}\\s*[,)]`).exec(rest);
    if (lit) add('vi-mock', str(lit[1]));
    else if (/^\s*import\s*\(/.test(rest)) continue; // vi.mock(import('x')) — inner import() handled above
    else unverifiable.push(`vi.${m[1]} with non-literal specifier`);
  }

  // D-219 P3: ambiguous regex / division decisions that could hide code.
  for (const a of lex.ambiguities) unverifiable.push(a);

  // Other code-loading constructs that defeat static analysis (any reference, not only direct calls,
  // so aliases such as `(0, eval)(…)`, `const e = eval`, `const F = Function` are caught too).
  if (/\beval\b/.test(sk)) unverifiable.push('eval reference (call or alias)');
  if (/\bFunction\b/.test(sk)) unverifiable.push('Function reference (constructor or alias)');
  if (/\.\s*constructor\s*\(/.test(sk)) unverifiable.push('constructor call (possible Function alias)');
  if (/\bmodule\s*(\?\.|\.)\s*constructor\b/.test(sk) || /\b_load\b|\b_resolveFilename\b/.test(sk)) {
    unverifiable.push('Module internals (module.constructor / _load / _resolveFilename)');
  }
  if (/\bcreateRequire\b/.test(sk)) unverifiable.push('createRequire');
  if (/(\?\.|\.)\s*require\b/.test(sk)) unverifiable.push('member require (module.require / alias)');
  if (/(^|[^.\w$])require\b(?!\s*\()/.test(sk)) unverifiable.push('require used as a value (alias / require.cache / require.resolve)');
  if (/\bgetBuiltinModule\b/.test(sk)) unverifiable.push('process.getBuiltinModule');
  if (/\bprocess\s*(\?\.|\.)\s*(binding|_linkedBinding|dlopen|mainModule)\b/.test(sk)) unverifiable.push('process low-level loader');
  // D-219 P2-1: the same loaders reached through ANY receiver (process alias, imported process).
  if (/(\?\.|\.)\s*(binding|_linkedBinding|dlopen)\s*\(/.test(sk)) unverifiable.push('low-level loader call (.binding / ._linkedBinding / .dlopen)');
  if (/(\?\.|\.)\s*mainModule\b/.test(sk)) unverifiable.push('mainModule access');
  if (/\b(globalThis|global)\s*(\?\.|\.)\s*process\b(?!\s*(\?\.|\.)\s*[A-Za-z_$])/.test(sk)) {
    unverifiable.push('globalThis.process / global.process used as a value (alias)');
  }
  for (const m of sk.matchAll(new RegExp(`\\[\\s*${STR}\\s*\\]\\s*(\\?\\.\\s*)?\\(`, 'g'))) {
    if (/^(binding|_linkedBinding|dlopen)$/.test(str(m[1]))) unverifiable.push(`computed low-level loader call '${str(m[1])}'`);
  }
  if (/\b(globalThis|global|process|module|require)\s*(\?\.\s*)?\[/.test(sk)) unverifiable.push('computed access on global / process / module / require');
  // Accepted value-free forms: an object-literal key `{ global: … }` and `vi.spyOn(globalThis, '<timer / fetch>')`.
  const globalSk = sk
    .replace(/([{,]\s*)global(\s*:)/g, '$1_key$2')
    .replace(new RegExp(`\\bvi\\s*\\.\\s*spyOn\\s*\\(\\s*globalThis\\s*,\\s*${STR}\\s*\\)`, 'g'), (all, id: string) =>
      /^(fetch|setInterval|setTimeout|clearInterval|clearTimeout)$/.test(str(id)) ? 'vi.spyOn(_spied)' : all);
  if (/\bglobalThis\b(?!\s*(\?\.|\.)\s*[A-Za-z_$])/.test(globalSk) || /(^|[^.\w$])global\b(?!\s*(\?\.|\.)\s*[A-Za-z_$]|\s*\{)/.test(globalSk)) {
    unverifiable.push('global object used as a value (alias)');
  }
  // `const p = process; p['binding'](…)` — process aliased so that its loader properties escape the
  // `process.binding` / `process[…]` rules (only `typeof process` and member access are accepted).
  if (/(^|[^.\w$])process\b(?!\s*(\?\.|\.)\s*[A-Za-z_$]|\s*[(<])/.test(sk.replace(/\btypeof\s+process\b/g, 'typeof P'))) {
    unverifiable.push('process object used as a value (alias)');
  }
  if (/(^|[^\w$])__(vite_ssr|vitest)_\w*/.test(sk)) unverifiable.push('vite-node / vitest internal loader');
  // obj['constructor'](…) / x['eval'] / x['require'] … — computed member access with a literal key that
  // is risky on ANY object. Process-only keys (binding, mainModule, dlopen) are covered by the
  // `process[…]`, `process.binding` and process-alias rules (a method / local function named
  // `process(` or `process<T>(` is not the global object, which is not callable), so a TS indexed-access type such as
  // `T['binding']` is not reported.
  for (const m of sk.matchAll(new RegExp(`\\[\\s*${STR}\\s*\\]`, 'g'))) {
    if (/^(constructor|eval|Function|require|getBuiltinModule|__proto__|prototype|import|globalThis|global|_load)$/.test(str(m[1]))) {
      unverifiable.push(`computed member access with key '${str(m[1])}'`);
    }
  }

  const fsWrite = /\b(writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|mkdir|rmSync|rmdirSync|unlinkSync|unlink|renameSync|copyFileSync|cpSync|createWriteStream|truncateSync|symlinkSync|chmodSync)\s*\(/.test(sk);
  const fsRead = /\b(readFileSync|readFile|readdirSync|readdir|createReadStream|opendirSync|opendir)\s*\(/.test(sk);

  // D-219 P2-3: banned paths held in string / template text. Strings used as module specifiers are
  // skipped here because they are already judged as import edges (BANNED_PATH_PATTERNS).
  const specs = new Set(refs.map((r) => r.spec));
  for (const t of [...lex.strings, ...lex.templateTexts]) {
    if (specs.has(t)) continue;
    const label = bannedLabel(t, STRING_BANNED_PATTERNS);
    if (label && !bannedStrings.includes(label)) bannedStrings.push(label);
  }

  return { refs, unverifiable, fsWrite, fsRead, bannedStrings };
}

// ---------------------------------------------------------------------------------------------
// (b) Import graph scan
// ---------------------------------------------------------------------------------------------

export type GraphVerdict = 'CLEAN' | 'ISOLATION_REVIEW' | 'FORBIDDEN' | 'UNVERIFIABLE';

export interface GraphFinding {
  kind: 'forbidden' | 'unverifiable' | 'isolation';
  reason: string;
  /** entry → … → node (root-relative paths); last element is the offending target (not read when forbidden). */
  chain: string[];
}

export interface GraphResult {
  entry: string;
  verdict: GraphVerdict;
  findings: GraphFinding[];
  scannedNodes: string[];
  packages: string[];
  /** isolation labels found in the entry test file itself */
  isolationDirect: string[];
  /** isolation labels found anywhere else in the graph */
  isolationTransitive: string[];
}

export interface ScanOptions {
  /** Absolute posix path of the backend package root (the only allowed tree). */
  root: string;
  view?: SourceView;
  /** Allowed bare package names (package.json dependencies + devDependencies). */
  allowedPackages: ReadonlySet<string>;
  /** Cache shared across entries (keyed by absolute path). */
  cache?: Map<string, ExtractResult>;
  /** Called before a node is read — lets tests assert that banned nodes are never read. */
  onRead?: (absPath: string) => void;
  /**
   * D-219 P2-3: nodes whose string literals may legitimately name banned paths (the allowlist
   * mechanism and its own test). Key: normalizeKey(absolute path), value: expected SHA-256 taken
   * from a fixed anchor / the anchored manifest. The exemption applies ONLY when the text read
   * hashes to exactly that value; import edges and loader rules are still checked.
   */
  stringScanTrusted?: ReadonlyMap<string, string>;
}

const ISOLATION_PACKAGES: ReadonlyArray<RegExp> = [
  /^firebase-admin$/,
  /^@google-cloud\//,
  /^googleapis$/,
  /^google-auth-library$/,
  /^@apple\/app-store-server-library$/,
];
const ISOLATION_BUILTINS = new Set(['net', 'http', 'https', 'http2', 'dgram', 'tls', 'dns']);
/** D-219 P2-1 / P3-3: built-ins that can load / evaluate code or reach native loaders. */
const UNVERIFIABLE_BUILTINS = new Set(['vm', 'worker_threads', 'cluster', 'module', 'process', 'inspector', 'repl', 'sqlite', 'wasi']);
/** Node built-in module names (without `node:`); kept literal so this module needs no `node:module`. */
const BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto', 'dgram',
  'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net',
  'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder',
  'sys', 'test', 'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
  'sqlite', 'sea',
]);

function packageNameOf(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

export function scanImportGraph(entryRel: string, opts: ScanOptions): GraphResult {
  const root = toPosix(opts.root).replace(/\/+$/, '');
  const view = opts.view ?? nodeSourceView;
  const cache = opts.cache ?? new Map<string, ExtractResult>();
  const findings: GraphFinding[] = [];
  const packages = new Set<string>();
  const isoDirect = new Set<string>();
  const isoTrans = new Set<string>();
  const parent = new Map<string, string | null>();
  const scanned: string[] = [];

  const rel = (abs: string) => (abs.startsWith(root + '/') ? abs.slice(root.length + 1) : abs);
  const chainTo = (abs: string): string[] => {
    const c: string[] = [];
    let cur: string | null | undefined = abs;
    while (cur) {
      c.unshift(rel(cur));
      cur = parent.get(cur);
    }
    return c;
  };

  const entryAbs = posix.normalize(`${root}/${toPosix(entryRel)}`);
  const entryBanned = bannedLabel(rel(entryAbs), BANNED_PATH_PATTERNS) ?? bannedLabel(rel(entryAbs), BANNED_NAME_PATTERNS);
  if (entryBanned) {
    findings.push({ kind: 'forbidden', reason: `entry path matches '${entryBanned}' (not read)`, chain: [rel(entryAbs)] });
  } else if (!entryAbs.startsWith(root + '/')) {
    findings.push({ kind: 'unverifiable', reason: 'entry outside package root', chain: [entryRel] });
  } else if (!view.isFile(entryAbs)) {
    findings.push({ kind: 'unverifiable', reason: 'entry file missing', chain: [rel(entryAbs)] });
  } else {
    parent.set(entryAbs, null);
    const queue: string[] = [entryAbs];
    while (queue.length > 0) {
      const node = queue.shift()!;
      scanned.push(rel(node));
      const isEntry = node === entryAbs;
      let ex = cache.get(node);
      if (!ex) {
        opts.onRead?.(node);
        let text: string;
        try {
          text = view.read(node);
        } catch {
          findings.push({ kind: 'unverifiable', reason: 'node unreadable', chain: chainTo(node) });
          continue;
        }
        if (/\.json$/i.test(node)) {
          // JSON has no imports; every JSON string value / key is still checked for banned paths.
          const labels: string[] = [];
          for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
            const label = bannedLabel(m[1].replace(/\\\//g, '/'), STRING_BANNED_PATTERNS);
            if (label && !labels.includes(label)) labels.push(label);
          }
          ex = { refs: [], unverifiable: [], fsWrite: false, fsRead: false, bannedStrings: labels };
        } else {
          ex = extractModuleRefs(text);
        }
        const trustedSha = opts.stringScanTrusted?.get(normalizeKey(node));
        if (trustedSha !== undefined && ex.bannedStrings.length > 0 && sha256Hex(text) === trustedSha.toLowerCase()) {
          ex = { ...ex, bannedStrings: [] };
        }
        cache.set(node, ex);
      }
      for (const u of ex.unverifiable) findings.push({ kind: 'unverifiable', reason: u, chain: chainTo(node) });
      for (const b of ex.bannedStrings) {
        findings.push({ kind: 'forbidden', reason: `string literal names a banned path ('${b}')`, chain: chainTo(node) });
      }

      let importsFs = false;
      for (const ref of ex.refs) {
        const spec = toPosix(ref.spec);
        const specBanned = bannedLabel(spec, BANNED_PATH_PATTERNS);
        if (specBanned) {
          findings.push({ kind: 'forbidden', reason: `${ref.kind} '${spec}' matches '${specBanned}' (not read)`, chain: [...chainTo(node), spec] });
          continue;
        }
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const target = posix.normalize(`${posix.dirname(node)}/${spec}`);
          if (!target.startsWith(root + '/')) {
            findings.push({ kind: 'unverifiable', reason: `${ref.kind} '${spec}' resolves outside the package root`, chain: [...chainTo(node), spec] });
            continue;
          }
          const tBanned = bannedLabel(rel(target), BANNED_PATH_PATTERNS);
          if (tBanned) {
            findings.push({ kind: 'forbidden', reason: `${ref.kind} '${spec}' → '${rel(target)}' matches '${tBanned}' (not read)`, chain: [...chainTo(node), rel(target)] });
            continue;
          }
          const candidates: string[] = [];
          if (/\.js$/i.test(target)) candidates.push(target.replace(/\.js$/i, '.ts'), target.replace(/\.js$/i, '.tsx'), target);
          else if (/\.mjs$/i.test(target)) candidates.push(target.replace(/\.mjs$/i, '.mts'), target);
          else if (/\.cjs$/i.test(target)) candidates.push(target.replace(/\.cjs$/i, '.cts'), target);
          else if (/\.(ts|mts|cts|tsx|json)$/i.test(target)) candidates.push(target);
          else candidates.push(`${target}.ts`, `${target}/index.ts`, `${target}.js`, `${target}/index.js`);
          const resolved = candidates.find((c) => view.isFile(c));
          if (!resolved) {
            findings.push({ kind: 'unverifiable', reason: `${ref.kind} '${spec}' cannot be resolved`, chain: [...chainTo(node), rel(target)] });
            continue;
          }
          const rBanned = bannedLabel(rel(resolved), BANNED_PATH_PATTERNS);
          if (rBanned) {
            findings.push({ kind: 'forbidden', reason: `${ref.kind} '${spec}' → '${rel(resolved)}' matches '${rBanned}' (not read)`, chain: [...chainTo(node), rel(resolved)] });
            continue;
          }
          if (!parent.has(resolved)) {
            parent.set(resolved, node);
            queue.push(resolved);
          }
          continue;
        }
        if (spec.startsWith('/') || /^[A-Za-z]:/.test(spec) || /^[a-z]+:/i.test(spec) && !spec.startsWith('node:')) {
          findings.push({ kind: 'unverifiable', reason: `${ref.kind} '${spec}' absolute / URL specifier`, chain: [...chainTo(node), spec] });
          continue;
        }
        const bare = spec.replace(/^node:/, '');
        const builtinName = bare.split('/')[0];
        const typeOnly = ref.kind === 'type-import';
        if (spec.startsWith('node:') || BUILTINS.has(builtinName)) {
          packages.add(`node:${bare}`);
          if (typeOnly) continue; // erased at runtime
          if (UNVERIFIABLE_BUILTINS.has(builtinName)) {
            findings.push({ kind: 'unverifiable', reason: `builtin 'node:${bare}' can load code dynamically`, chain: [...chainTo(node), spec] });
          }
          if (builtinName === 'fs') importsFs = true;
          if (ISOLATION_BUILTINS.has(builtinName)) (isEntry ? isoDirect : isoTrans).add(`node:${bare}`);
          continue;
        }
        const pkg = packageNameOf(spec);
        packages.add(pkg);
        if (!opts.allowedPackages.has(pkg)) {
          findings.push({ kind: 'unverifiable', reason: `package '${pkg}' is not a declared dependency`, chain: [...chainTo(node), spec] });
          continue;
        }
        if (!typeOnly && isRuntimeLoaderPackage(spec)) {
          findings.push({ kind: 'unverifiable', reason: `runtime import of tooling '${spec}' (vitest/* / tsx / vite-node / typescript)`, chain: [...chainTo(node), spec] });
          continue;
        }
        if (typeOnly) continue;
        if (ISOLATION_PACKAGES.some((re) => re.test(pkg))) (isEntry ? isoDirect : isoTrans).add(pkg);
      }
      if (importsFs && ex.fsWrite) (isEntry ? isoDirect : isoTrans).add(`fs-write@${rel(node)}`);
      if (importsFs && ex.fsRead) (isEntry ? isoDirect : isoTrans).add(`fs-read@${rel(node)}`);
    }
  }

  for (const l of isoDirect) findings.push({ kind: 'isolation', reason: `direct: ${l}`, chain: [rel(entryAbs)] });

  let verdict: GraphVerdict = 'CLEAN';
  if (findings.some((f) => f.kind === 'forbidden')) verdict = 'FORBIDDEN';
  else if (findings.some((f) => f.kind === 'unverifiable')) verdict = 'UNVERIFIABLE';
  else if (isoDirect.size > 0) verdict = 'ISOLATION_REVIEW';

  return {
    entry: toPosix(entryRel),
    verdict,
    findings,
    scannedNodes: scanned,
    packages: [...packages].sort(),
    isolationDirect: [...isoDirect].sort(),
    isolationTransitive: [...isoTrans].sort(),
  };
}

// ---------------------------------------------------------------------------------------------
// (c) Integrity
// ---------------------------------------------------------------------------------------------

export interface ShaManifestResult {
  ok: boolean;
  entries: Map<string, string>;
  errors: string[];
}

/** Parses `sha256sum` output: `<64 hex> <space|*><path>`; '#' lines and blank lines ignored. */
export function parseShaManifest(text: string): ShaManifestResult {
  const entries = new Map<string, string>();
  const errors: string[] = [];
  text.replace(/^﻿/, '').split(/\r?\n/).forEach((line, idx) => {
    if (line.trim() === '' || line.startsWith('#')) return;
    const m = /^([0-9a-fA-F]{64}) [ *](\S.*)$/.exec(line);
    if (!m) {
      errors.push(`line ${idx + 1}: not '<sha256> <path>'`);
      return;
    }
    const key = normalizeKey(m[2]);
    if (entries.has(key)) errors.push(`line ${idx + 1}: duplicate path`);
    else entries.set(key, m[1].toLowerCase());
  });
  if (entries.size === 0 && errors.length === 0) errors.push('empty manifest');
  return { ok: errors.length === 0, entries, errors };
}

export function normalizeKey(p: string): string {
  return toPosix(p).trim().toLowerCase();
}

export interface IntegrityResult {
  ok: boolean;
  checked: number;
  mismatched: string[];
  missingExpected: string[];
  unreadable: string[];
  actual: Map<string, string>;
}

/**
 * Every path in `requiredPaths` must have an expected SHA in `expected` and the actual SHA must
 * match. Extra manifest entries are verified too. Any gap → not ok (fail-closed).
 */
export function verifyIntegrity(
  requiredPaths: readonly string[],
  expected: ReadonlyMap<string, string>,
  readBytes: (absPath: string) => Uint8Array = (p) => readFileSync(p),
): IntegrityResult {
  const mismatched: string[] = [];
  const missingExpected: string[] = [];
  const unreadable: string[] = [];
  const actual = new Map<string, string>();
  const all = new Map<string, string>();
  for (const p of requiredPaths) all.set(normalizeKey(p), p);
  for (const k of expected.keys()) if (!all.has(k)) all.set(k, k);
  if (requiredPaths.length === 0) missingExpected.push('<no required paths>');
  for (const [key, original] of all) {
    const exp = expected.get(key);
    if (exp === undefined) {
      missingExpected.push(original);
      continue;
    }
    let sha: string;
    try {
      sha = sha256Hex(readBytes(original));
    } catch {
      unreadable.push(original);
      continue;
    }
    actual.set(key, sha);
    if (sha !== exp.toLowerCase()) mismatched.push(original);
  }
  return {
    ok: mismatched.length === 0 && missingExpected.length === 0 && unreadable.length === 0,
    checked: actual.size,
    mismatched,
    missingExpected,
    unreadable,
    actual,
  };
}

// ---------------------------------------------------------------------------------------------
// (d) Post-run file set + counters
// ---------------------------------------------------------------------------------------------

export interface RunCounts {
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  total: number | null;
}

export interface RunSetResult {
  accepted: boolean;
  setMatches: boolean;
  ranFiles: string[];
  extra: string[];
  missing: string[];
  duplicates: string[];
  fileStatus: Record<string, 'pass' | 'fail' | 'skip'>;
  files: RunCounts | null;
  tests: RunCounts | null;
  exit: number | null;
  reasons: string[];
}

export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function parseCounts(line: string): RunCounts {
  const c: RunCounts = { passed: 0, failed: 0, skipped: 0, todo: 0, total: null };
  for (const m of line.matchAll(/(\d+)\s+(passed|failed|skipped|todo)/g)) {
    const n = Number(m[1]);
    if (m[2] === 'passed') c.passed += n;
    else if (m[2] === 'failed') c.failed += n;
    else if (m[2] === 'skipped') c.skipped += n;
    else c.todo += n;
  }
  const t = /\((\d+)\)\s*$/.exec(line.trim());
  c.total = t ? Number(t[1]) : null;
  return c;
}

export function checkRunSet(allowlist: readonly string[], runOutputText: string): RunSetResult {
  const text = stripAnsi(runOutputText).replace(/\r/g, '');
  const reasons: string[] = [];
  const fileStatus: Record<string, 'pass' | 'fail' | 'skip'> = {};
  const ranFiles: string[] = [];
  const duplicates: string[] = [];
  let files: RunCounts | null = null;
  let tests: RunCounts | null = null;
  let exit: number | null = null;

  for (const line of text.split('\n')) {
    const fm = /^\s{0,2}(✓|×|❯|↓|✗)\s+(\S+\.test\.ts)(?=\s|$)/.exec(line);
    if (fm) {
      const f = toPosix(fm[2]);
      if (Object.prototype.hasOwnProperty.call(fileStatus, f)) duplicates.push(f);
      else ranFiles.push(f);
      fileStatus[f] = fm[1] === '✓' ? 'pass' : fm[1] === '↓' ? 'skip' : 'fail';
      continue;
    }
    const tf = /^\s*Test Files\s+(.*)$/.exec(line);
    if (tf) {
      if (files) reasons.push('multiple Test Files summary lines');
      files = parseCounts(tf[1]);
      continue;
    }
    const ts = /^\s*Tests\s+(\d.*)$/.exec(line);
    if (ts) {
      if (tests) reasons.push('multiple Tests summary lines');
      tests = parseCounts(ts[1]);
      continue;
    }
    const ex = /^\s*EXIT=(\d+)\s*$/.exec(line);
    if (ex) {
      if (exit !== null) reasons.push('multiple EXIT lines');
      exit = Number(ex[1]);
    }
  }

  const allowed = new Set(allowlist.map(toPosix));
  const ranSet = new Set(ranFiles);
  const extra = ranFiles.filter((f) => !allowed.has(f));
  const missing = [...allowed].filter((f) => !ranSet.has(f));
  const setMatches = allowlist.length > 0 && extra.length === 0 && missing.length === 0 && duplicates.length === 0;

  if (allowlist.length === 0) reasons.push('empty allowlist');
  if (extra.length) reasons.push(`extra files: ${extra.length}`);
  if (missing.length) reasons.push(`missing files: ${missing.length}`);
  if (duplicates.length) reasons.push(`duplicate file lines: ${duplicates.length}`);
  if (!files) reasons.push('no Test Files summary');
  if (!tests) reasons.push('no Tests summary');
  if (exit === null) reasons.push('no EXIT line');
  else if (exit !== 0) reasons.push(`EXIT=${exit}`);
  if (files) {
    if (files.failed > 0) reasons.push(`failed files: ${files.failed}`);
    if (files.total !== allowlist.length) reasons.push(`Test Files total ${files.total} != allowlist ${allowlist.length}`);
  }
  if (tests && tests.failed > 0) reasons.push(`failed tests: ${tests.failed}`);
  if (Object.values(fileStatus).some((s) => s === 'fail')) reasons.push('a file reported failure');

  return {
    accepted: reasons.length === 0 && setMatches,
    setMatches,
    ranFiles,
    extra,
    missing,
    duplicates,
    fileStatus,
    files,
    tests,
    exit,
    reasons,
  };
}

// ---------------------------------------------------------------------------------------------
// (e) D-219 preflight — runs inside backend/vitest.config.ts before the test runner starts
// ---------------------------------------------------------------------------------------------

/**
 * Environment settings that point at real credentials, an emulator or a production / cloud
 * target. If any is DEFINED (even empty) the run is rejected. Only the NAME is reported, never
 * the value.
 */
export const PREFLIGHT_FORBIDDEN_ENV: ReadonlyArray<{ name: string; why: string }> = [
  { name: 'GOOGLE_APPLICATION_CREDENTIALS', why: 'real credential file path' },
  { name: 'OPENAI_API_KEY', why: 'real API credential' },
  { name: 'APPLE_IAP_PRIVATE_KEY', why: 'real store credential' },
  { name: 'AI_JWT_SECRET', why: 'real signing secret' },
  { name: 'ORACLY_REWARDED_AD_CLAIM_SECRET', why: 'real signing secret' },
  { name: 'CLOUDSDK_AUTH_ACCESS_TOKEN', why: 'real cloud token' },
  { name: 'GOOGLE_OAUTH_ACCESS_TOKEN', why: 'real cloud token' },
  { name: 'FIRESTORE_EMULATOR_HOST', why: 'emulator target' },
  { name: 'FIREBASE_AUTH_EMULATOR_HOST', why: 'emulator target' },
  { name: 'FIREBASE_STORAGE_EMULATOR_HOST', why: 'emulator target' },
  { name: 'STORAGE_EMULATOR_HOST', why: 'emulator target' },
  { name: 'PUBSUB_EMULATOR_HOST', why: 'emulator target' },
  { name: 'CLOUD_TASKS_EMULATOR_HOST', why: 'emulator target' },
  { name: 'FIREBASE_PROJECT_ID', why: 'cloud project target' },
  { name: 'GOOGLE_CLOUD_PROJECT', why: 'cloud project target' },
  { name: 'GCLOUD_PROJECT', why: 'cloud project target' },
  { name: 'GCP_PROJECT', why: 'cloud project target' },
  { name: 'CLOUDSDK_CORE_PROJECT', why: 'cloud project target' },
  { name: 'FIREBASE_CONFIG', why: 'cloud project target' },
  { name: 'FIRESTORE_DATABASE_ID', why: 'database target' },
  { name: 'PLAY_QA_DATABASE_ID', why: 'database target' },
  { name: 'K_SERVICE', why: 'Cloud Run runtime' },
  { name: 'K_REVISION', why: 'Cloud Run runtime' },
  { name: 'CLOUD_RUN_JOB', why: 'Cloud Run runtime' },
  // D-219 P2-2 additions
  { name: 'CLOUDSDK_CONFIG', why: 'cloud SDK credential directory' },
  { name: 'GOOGLE_CLOUD_QUOTA_PROJECT', why: 'cloud project target' },
  { name: 'GCE_METADATA_HOST', why: 'metadata server (credential source)' },
  { name: 'GCE_METADATA_IP', why: 'metadata server (credential source)' },
  { name: 'METADATA_SERVER_DETECTION', why: 'metadata server (credential source)' },
  { name: 'GOOGLE_API_KEY', why: 'real API credential' },
  { name: 'FIREBASE_TOKEN', why: 'real cloud token' },
  { name: 'FIREBASE_DATABASE_EMULATOR_HOST', why: 'emulator target' },
  { name: 'FIREBASE_EMULATOR_HUB', why: 'emulator target' },
  { name: 'HTTP_PROXY', why: 'network egress route' },
  { name: 'HTTPS_PROXY', why: 'network egress route' },
  { name: 'http_proxy', why: 'network egress route (lower-case form, POSIX)' },
  { name: 'https_proxy', why: 'network egress route (lower-case form, POSIX)' },
  { name: 'NODE_EXTRA_CA_CERTS', why: 'TLS trust change' },
  { name: 'NODE_PATH', why: 'module resolution change' },
  // cross-check with backend/src/config.ts setting names (name-only extraction, D-219 first pass)
  { name: 'APPLE_IAP_KEY_ID', why: 'store credential identifier' },
  { name: 'APPLE_IAP_ISSUER_ID', why: 'store credential identifier' },
];

/**
 * D-219 P2-4: ANY non-empty NODE_OPTIONS is rejected (it can preload code before the config and
 * this preflight run). Only the name is reported, never the value.
 */
export function checkTestEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  execArgv: readonly string[],
  /** D-221 — names validated by a stricter dedicated check instead (emulator host / demo project only). */
  exempt: ReadonlySet<string> = new Set(),
): string[] {
  const errors: string[] = [];
  for (const { name, why } of PREFLIGHT_FORBIDDEN_ENV) {
    if (exempt.has(name)) continue;
    if (isDefined(env, name)) {
      errors.push(`environment setting ${name} is defined (${why}); unset it for allowlisted unit tests`);
    }
  }
  const nodeOptions = env.NODE_OPTIONS;
  if (typeof nodeOptions === 'string' && nodeOptions.trim() !== '') {
    errors.push('environment setting NODE_OPTIONS is not empty (could preload code before the preflight)');
  }
  if (execArgv.length > 0) errors.push(`node was started with ${execArgv.length} extra runtime flag(s) (execArgv not empty)`);
  return errors;
}

function isDefined(env: Readonly<Record<string, string | undefined>>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined;
}

// ---------------------------------------------------------------------------------------------
// D-221 — emulator gate (used only by backend/vitest.emulator.config.ts)
// ---------------------------------------------------------------------------------------------

/** Emulator host settings: if defined, each must be a loopback host:port. */
export const EMULATOR_HOST_SETTINGS: readonly string[] = [
  'FIRESTORE_EMULATOR_HOST',
  'FIREBASE_AUTH_EMULATOR_HOST',
  'FIREBASE_STORAGE_EMULATOR_HOST',
  'STORAGE_EMULATOR_HOST',
  'PUBSUB_EMULATOR_HOST',
  'CLOUD_TASKS_EMULATOR_HOST',
  'FIREBASE_DATABASE_EMULATOR_HOST',
  'FIREBASE_EMULATOR_HUB',
];
/** Project id settings: at least one required, each must be a `demo-` project (never a real project). */
export const EMULATOR_PROJECT_SETTINGS: readonly string[] = [
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT',
  'FIREBASE_PROJECT_ID',
  'GCP_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
];
const LOOPBACK_HOST_PORT_RE = /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/i;
const DEMO_PROJECT_RE = /^demo-[a-z0-9-]{1,60}$/;

/**
 * Emulator runs are OFF by default. `enabled` comes from a constant in vitest.emulator.config.ts
 * (EMULATOR_RUNS_ENABLED, changed only by a PO decision) — never from the environment. When on:
 * a loopback FIRESTORE_EMULATOR_HOST is required, every emulator host must be loopback, every
 * project id must be `demo-…` (at least one), and every other forbidden setting of the unit
 * preflight (credentials, Cloud Run, database ids, proxies, NODE_OPTIONS, execArgv) still rejects.
 * Values are never printed.
 */
export function checkEmulatorEnvironment(
  enabled: boolean,
  env: Readonly<Record<string, string | undefined>>,
  execArgv: readonly string[],
): string[] {
  if (enabled !== true) {
    return ['emulator runs are disabled (EMULATOR_RUNS_ENABLED=false in vitest.emulator.config.ts; enabling is a PO decision; no environment setting can enable it)'];
  }
  const exempt = new Set([...EMULATOR_HOST_SETTINGS, ...EMULATOR_PROJECT_SETTINGS]);
  const errors = checkTestEnvironment(env, execArgv, exempt);
  if (!isDefined(env, 'FIRESTORE_EMULATOR_HOST')) errors.push('FIRESTORE_EMULATOR_HOST is required (loopback emulator target)');
  for (const name of EMULATOR_HOST_SETTINGS) {
    if (isDefined(env, name) && !LOOPBACK_HOST_PORT_RE.test(String(env[name]).trim())) {
      errors.push(`${name} is not a loopback host:port (remote / unverified emulator target)`);
    }
  }
  const projects = EMULATOR_PROJECT_SETTINGS.filter((name) => isDefined(env, name));
  if (projects.length === 0) errors.push('a demo- project id is required (GCLOUD_PROJECT or equivalent)');
  for (const name of projects) {
    if (!DEMO_PROJECT_RE.test(String(env[name]).trim())) errors.push(`${name} is not a demo- project id (real project refused)`);
  }
  return errors;
}

export interface ArgvResult {
  ok: boolean;
  files: string[];
  errors: string[];
}

function describeArg(a: string): string {
  const shown = a.length > 80 ? `${a.slice(0, 80)}…` : a;
  return JSON.stringify(shown);
}

/**
 * Accepts exactly: `<node> <backend>/node_modules/vitest/vitest.mjs run tests/<a>.test.ts [tests/<b>.test.ts …]`.
 * Every flag (`--config`, `--root`, `--dir`, `--project`, `-t`, `--changed`, `--related`, `--watch`,
 * `--reporter`, `--configLoader`, …), every other sub-command, an empty list, wildcards, directories,
 * `..`, absolute / backslash paths, `file:line` filters, banned names and duplicates are rejected.
 */
/**
 * D-221 — argv mode. `unit` (default): the standard config; every flag is rejected, files are
 * tests/<name>.test.ts. `emulator`: only `run --config <configArg>` (or `--config=<configArg>`)
 * directly after `run`, then emulator/<name>.test.ts files; any other flag is rejected.
 */
export type ArgvMode = { kind: 'unit' } | { kind: 'emulator'; configArg: string };

export function parseVitestArgv(
  argv: readonly string[],
  expectedEntry: string,
  realpath: (p: string) => string,
  mode: ArgvMode = { kind: 'unit' },
): ArgvResult {
  const fail = (errors: string[]): ArgvResult => ({ ok: false, files: [], errors });
  const dir: TestSuiteDir = mode.kind === 'emulator' ? 'emulator' : 'tests';
  const entryRe = entryReFor(dir);
  if (argv.length < 2) return fail(['process argv has no runner entry']);
  let entry: string;
  try {
    entry = toPosix(realpath(argv[1])).toLowerCase();
  } catch {
    return fail(['runner entry cannot be resolved']);
  }
  if (entry !== toPosix(expectedEntry).toLowerCase()) {
    return fail(['runner entry is not backend/node_modules/vitest/vitest.mjs (other binary / programmatic API / other launcher)']);
  }
  if (argv[2] !== 'run') {
    return fail([`first CLI argument must be 'run' (got ${argv[2] === undefined ? 'nothing' : describeArg(argv[2])}; watch / bench / list / related / default command are rejected)`]);
  }
  let rest = argv.slice(3);
  if (mode.kind === 'emulator') {
    if (rest[0] === '--config' && rest[1] === mode.configArg) rest = rest.slice(2);
    else if (rest[0] === `--config=${mode.configArg}`) rest = rest.slice(1);
    else return fail([`emulator mode requires 'run --config ${mode.configArg}' directly after the runner entry`]);
  }
  if (rest.length === 0) return fail([`empty file list: explicit ${dir}/<name>.test.ts arguments from the allowlist are required`]);
  const errors: string[] = [];
  const files: string[] = [];
  const seen = new Set<string>();
  rest.forEach((a, idx) => {
    const k = idx + 1;
    if (a.startsWith('-')) errors.push(`argument ${k}: CLI flag ${describeArg(a.split('=')[0])} is not allowed`);
    else if (a.trim() === '') errors.push(`argument ${k}: empty argument`);
    else if (/[*?[\]{}!]/.test(a)) errors.push(`argument ${k}: wildcard / glob character in ${describeArg(a)}`);
    else if (a.includes('..')) errors.push(`argument ${k}: '..' in ${describeArg(a)}`);
    else if (/^([A-Za-z]:|\/|\\)/.test(a)) errors.push(`argument ${k}: absolute path ${describeArg(a)}`);
    else if (a.includes('\\')) errors.push(`argument ${k}: backslash path ${describeArg(a)}`);
    else if (a.endsWith('/') || !a.endsWith('.test.ts')) errors.push(`argument ${k}: not a single .test.ts file (directory / filter / other): ${describeArg(a)}`);
    else if (!entryRe.test(a)) errors.push(`argument ${k}: must be ${dir}/<name>.test.ts (no sub-directory, no file:line): ${describeArg(a)}`);
    else {
      const banned = bannedLabel(a, BANNED_NAME_PATTERNS);
      if (banned) errors.push(`argument ${k}: banned name fragment '${banned}'`);
      else if (seen.has(a.toLowerCase())) errors.push(`argument ${k}: duplicate ${describeArg(a)}`);
      else {
        seen.add(a.toLowerCase());
        files.push(a);
      }
    }
  });
  return errors.length ? fail(errors) : { ok: true, files, errors: [] };
}

export interface PinnedFile {
  path: string;
  sha: string;
}

export interface PreflightIo {
  readBytes(absPath: string): Uint8Array;
  isFile(absPath: string): boolean;
  /** D-219 P3-1: real path (symlinks / junctions resolved). Throwing = unresolvable. */
  realpath(absPath: string): string;
  /** Source view for the import graph scan (defaults to the real file system). */
  view?: SourceView;
}

export interface PreflightInput {
  /** D-221 — suite directory of the allowlist entries (default 'tests'; 'emulator' only from the emulator config). */
  testDir?: TestSuiteDir;
  /** Absolute posix path of the backend package root. */
  root: string;
  /** Output of parseVitestArgv (tests/<name>.test.ts). */
  files: readonly string[];
  allowlistPath: string;
  /** Fixed anchor from vitest.config.ts. */
  allowlistSha: string;
  manifestPath: string;
  /** Fixed anchor from vitest.config.ts. */
  manifestSha: string;
  /** Mechanism modules with fixed anchors from vitest.config.ts. */
  modules: readonly PinnedFile[];
  /** Files that must not exist (e.g. vitest.workspace.* / vitest.projects.* that vitest would auto-load). */
  forbiddenFiles: readonly string[];
  allowedPackages: ReadonlySet<string>;
  /**
   * D-219 P2-3: absolute paths whose string literals may name banned paths (mechanism + its test).
   * Exempt only when the scanned text hashes to the pin in the ANCHORED manifest.
   */
  stringScanTrusted: readonly string[];
  io: PreflightIo;
}

export interface PreflightResult {
  ok: boolean;
  errors: string[];
  pinned: PinnedFile[];
  graph: GraphResult[];
  /** D-219 P3-2: number of transitively scanned nodes pinned for the post-run recheck. */
  graphPinned: number;
}

function shaOf(io: PreflightIo, p: string): string | null {
  try {
    return sha256Hex(io.readBytes(p));
  } catch {
    return null;
  }
}

/**
 * Pre-run checks after argv / environment: forbidden auto-loaded files, fixed SHA anchors of the
 * allowlist and the manifest, allowlist membership, manifest ↔ anchor cross-check, manifest
 * integrity of every listed file, and the transitive import graph of every requested file.
 * Mismatch messages include the measured SHA so the coordinator can compare it with an
 * independent sha256sum; changing an anchor still requires editing vitest.config.ts.
 */
export function runPreflight(input: PreflightInput): PreflightResult {
  const errors: string[] = [];
  const graph: GraphResult[] = [];
  const root = toPosix(input.root).replace(/\/+$/, '');
  const io = input.io;

  if (input.files.length === 0) errors.push('empty file list');

  for (const f of input.forbiddenFiles) {
    if (io.isFile(f)) errors.push(`auto-loaded file present (would run outside the preflight): ${f}`);
  }

  const allowlistActual = shaOf(io, input.allowlistPath);
  if (allowlistActual !== input.allowlistSha.toLowerCase()) {
    errors.push(`allowlist SHA anchor mismatch: ${input.allowlistPath} expected ${input.allowlistSha} actual ${allowlistActual ?? '<unreadable>'}`);
  }
  const manifestActual = shaOf(io, input.manifestPath);
  if (manifestActual !== input.manifestSha.toLowerCase()) {
    errors.push(`manifest SHA anchor mismatch: ${input.manifestPath} expected ${input.manifestSha} actual ${manifestActual ?? '<unreadable>'}`);
  }

  let allowText = '';
  try {
    allowText = new TextDecoder('utf-8', { fatal: true }).decode(io.readBytes(input.allowlistPath));
  } catch {
    errors.push('allowlist unreadable');
  }
  const allow = parseAllowlist(allowText, input.testDir ?? 'tests');
  for (const e of allow.errors) errors.push(`allowlist: ${e}`);
  const allowed = new Set(allow.entries);
  const members = input.files.filter((f) => allowed.has(f));
  for (const f of input.files) if (!allowed.has(f)) errors.push(`not in the allowlist: ${describeArg(f)}`);

  let manifestText = '';
  try {
    manifestText = new TextDecoder('utf-8', { fatal: true }).decode(io.readBytes(input.manifestPath));
  } catch {
    errors.push('manifest unreadable');
  }
  const manifest = parseShaManifest(manifestText);
  for (const e of manifest.errors) errors.push(`manifest: ${e}`);
  // The manifest is not its own only source of trust: its pins for the allowlist and the
  // mechanism modules must equal the fixed anchors in vitest.config.ts.
  const crossCheck: PinnedFile[] = [{ path: input.allowlistPath, sha: input.allowlistSha }, ...input.modules];
  for (const a of crossCheck) {
    const m = manifest.entries.get(normalizeKey(a.path));
    if (m !== a.sha.toLowerCase()) errors.push(`manifest pin for ${a.path} (${m ?? 'missing'}) != config anchor ${a.sha}`);
  }
  if (allow.ok && manifest.ok) {
    const required = [input.allowlistPath, ...input.modules.map((m) => m.path), ...allow.entries.map((e) => `${root}/${e}`)];
    const integrity = verifyIntegrity(required, manifest.entries, (p) => io.readBytes(p));
    for (const p of integrity.mismatched) {
      errors.push(`manifest SHA mismatch: ${p} expected ${manifest.entries.get(normalizeKey(p))} actual ${integrity.actual.get(normalizeKey(p))}`);
    }
    for (const p of integrity.missingExpected) errors.push(`manifest has no SHA for ${p} (actual ${shaOf(io, p) ?? '<unreadable>'})`);
    for (const p of integrity.unreadable) errors.push(`file listed in the manifest is unreadable: ${p}`);
  }

  // D-219 P3-1: no symlink / junction / case alias for the requested files and mechanism modules.
  const realCheck = [...input.files.map((f) => `${root}/${f}`), ...input.modules.map((m) => toPosix(m.path))];
  for (const p of realCheck) {
    let real: string | null;
    try {
      real = toPosix(io.realpath(p));
    } catch {
      real = null;
    }
    if (real !== p) errors.push(`real path differs (symlink / junction / case alias / missing): ${p}`);
  }

  const trusted = new Map<string, string>();
  for (const p of input.stringScanTrusted) {
    const pinnedSha = manifest.entries.get(normalizeKey(p));
    if (pinnedSha && manifestActual === input.manifestSha.toLowerCase()) trusted.set(normalizeKey(p), pinnedSha);
  }
  const cache = new Map<string, ExtractResult>();
  for (const f of members) {
    const r = scanImportGraph(f, { root, view: io.view, allowedPackages: input.allowedPackages, cache, stringScanTrusted: trusted });
    graph.push(r);
    if (r.verdict === 'FORBIDDEN' || r.verdict === 'UNVERIFIABLE') {
      const first = r.findings.find((x) => x.kind === 'forbidden') ?? r.findings.find((x) => x.kind === 'unverifiable');
      errors.push(`import graph ${r.verdict}: ${f}${first ? ` | ${first.reason} :: ${first.chain.join(' -> ')}` : ''}`);
    }
  }

  const pinned: PinnedFile[] = [];
  const pinnedKeys = new Set<string>();
  const pin = (p: string) => {
    const k = normalizeKey(p);
    if (pinnedKeys.has(k)) return;
    const sha = shaOf(io, p);
    if (sha) {
      pinnedKeys.add(k);
      pinned.push({ path: p, sha });
    } else errors.push(`cannot pin (unreadable): ${p}`);
  };
  pin(input.allowlistPath);
  pin(input.manifestPath);
  for (const m of input.modules) pin(m.path);
  for (const f of input.files) pin(`${root}/${f}`);
  // D-219 P3-2: every node read by the transitive scan (src modules, test helpers, JSON) is pinned
  // too, so a change during the run is detected by the post-run recheck.
  const before = pinned.length;
  for (const g of graph) for (const n of g.scannedNodes) pin(`${root}/${n}`);
  const graphPinned = pinned.length - before;

  return { ok: errors.length === 0, errors, pinned, graph, graphPinned };
}

/** Post-run integrity: every pinned file must still have the SHA measured by the preflight. */
export function recheckPinned(pinned: readonly PinnedFile[], readBytes: (p: string) => Uint8Array): { ok: boolean; mismatched: string[] } {
  const mismatched: string[] = [];
  for (const p of pinned) {
    let sha: string | null;
    try {
      sha = sha256Hex(readBytes(p.path));
    } catch {
      sha = null;
    }
    if (sha !== p.sha) mismatched.push(p.path);
  }
  return { ok: pinned.length > 0 && mismatched.length === 0, mismatched };
}
