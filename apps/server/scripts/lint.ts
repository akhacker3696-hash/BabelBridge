/**
 * Repository lint: the binding rules that are not type errors, checked lexically (AGENTS rules 2,
 * 3, 5, 6).
 *
 * No ESLint on purpose: rule 1 forbids a dependency without an ADR, these rules are lexical, and an
 * explicit list cannot silently drift the way a copied config does. A rule that needs type
 * information is the moment to propose ESLint properly.
 *
 * Comments are masked, so prose like "any HTTP service" is not a finding. String contents are kept,
 * because `origin: '*'` is itself a string. Known gap: a banned call inside a template expression is
 * not seen.
 *
 *   npm run lint
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

type Rule = {
  readonly id: string;
  readonly message: string;
  readonly pattern: RegExp;
};

const SOURCE_RULES: readonly Rule[] = [
  {
    id: 'no-any',
    message: 'no `any`: give it a real type (AGENTS.md rule 2)',
    pattern: /(?::|as)\s+any\b|<any>/,
  },
  {
    id: 'no-suppressions',
    message: 'no @ts-ignore / @ts-expect-error / eslint-disable (AGENTS.md rule 2)',
    pattern: /@ts-(?:ignore|expect-error)|eslint-disable/,
  },
  {
    id: 'no-console-log',
    message: 'use the structured logger, not console.log (AGENTS.md rule 3)',
    pattern: /console\.log\s*\(/,
  },
  {
    id: 'no-eval-or-html',
    message: 'no dangerouslySetInnerHTML / eval / new Function / child_process (AGENTS.md rule 5)',
    pattern: /dangerouslySetInnerHTML|\beval\s*\(|new\s+Function\s*\(|child_process/,
  },
  {
    id: 'no-wildcard-cors',
    message: "CORS must never be origin: '*' (AGENTS.md rule 6)",
    pattern: /origin\s*:\s*['"]\*['"]/,
  },
];

const TEST_RULES: readonly Rule[] = [
  {
    id: 'no-skipped-tests',
    message: 'no skipped or todo tests: fix the cause (AGENTS.md rule 2)',
    pattern: /\b(?:it|test|describe)\.(?:skip|todo)\s*\(/,
  },
];

type Target = { readonly dir: string; readonly rules: readonly Rule[] };

const TARGETS: readonly Target[] = [
  { dir: 'apps/server/src', rules: SOURCE_RULES },
  { dir: 'apps/web/src', rules: SOURCE_RULES },
  { dir: 'packages/shared/src', rules: SOURCE_RULES },
  { dir: 'apps/server/test', rules: TEST_RULES },
];

/** Blank out comments while keeping every offset and newline, so line numbers stay true. */
function maskComments(source: string): string {
  const out = [...source];
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' ';
  };

  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    const quote = char === '"' || char === "'" || char === '`';

    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (quote) {
      let cursor = index + 1;
      while (cursor < source.length) {
        if (source[cursor] === '\\') {
          cursor += 2;
          continue;
        }
        if (source[cursor] === char) break;
        cursor += 1;
      }
      index = cursor + 1;
      continue;
    }
    index += 1;
  }
  return out.join('');
}

function sourceFiles(dir: string): string[] {
  const absolute = path.join(ROOT, dir);
  const files: string[] = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(relative));
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) files.push(relative);
  }
  return files;
}

type Finding = { readonly file: string; readonly line: number; readonly column: number; readonly rule: Rule };

function lineAt(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const line = before.split('\n').length;
  return { line, column: offset - (before.lastIndexOf('\n') + 1) + 1 };
}

const findings: Finding[] = [];
for (const target of TARGETS) {
  for (const file of sourceFiles(target.dir)) {
    const raw = readFileSync(path.join(ROOT, file), 'utf8');
    const masked = maskComments(raw);
    for (const rule of target.rules) {
      const pattern = new RegExp(rule.pattern.source, 'g');
      for (let match = pattern.exec(masked); match !== null; match = pattern.exec(masked)) {
        const { line, column } = lineAt(masked, match.index);
        findings.push({ file, line, column, rule });
      }
    }
  }
}

if (findings.length === 0) {
  process.stdout.write(`lint: clean (${TARGETS.length} roots, no findings)\n`);
} else {
  findings.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
  for (const finding of findings) {
    process.stdout.write(
      `${finding.file}:${finding.line}:${finding.column}  ${finding.rule.id}  ${finding.rule.message}\n`,
    );
  }
  process.stdout.write(`lint: ${findings.length} finding(s)\n`);
  process.exitCode = 1;
}
