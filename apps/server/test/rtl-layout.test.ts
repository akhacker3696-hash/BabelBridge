/**
 * RTL layout guard (Phase 6.11).
 *
 * The interface flips to right-to-left for Arabic and Hebrew by setting `<html dir>`.
 * A physical Tailwind utility (`ml-*`, `left-*`, `text-left`, …) does not flip with it,
 * so a panel can sit or pad on the wrong side in those languages. The web app has no
 * test runner, so this suite lives here and reads the source files by path.
 *
 * Only string literals are scanned, so comments and identifiers are not flagged. Two
 * classes are allowed on purpose: the speech-bubble tail (`rounded-bl-md` /
 * `rounded-br-md`) is chosen in `MessageList.tsx` from the interface direction, because
 * the bubble has `dir="auto"` and a CSS logical corner would follow the message text.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const WEB_SRC = new URL('../../web/src/', import.meta.url);

/** Physical left/right utilities that do not mirror under `dir="rtl"`. */
const PHYSICAL_DIRECTION =
  /(?:^|[\s"'`:])-?(ml|mr|pl|pr|left|right|text-left|text-right|border-l|border-r|rounded-l|rounded-r|rounded-tl|rounded-tr|rounded-bl|rounded-br|translate-x)-[^\s"'`]*/g;

const STRING_LITERAL = /'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g;

const DIRECTION_AWARE_TAIL = new Set(['rounded-bl-md', 'rounded-br-md']);

type SourceFile = { readonly path: string; readonly source: string };

function tsxFiles(dir: URL): SourceFile[] {
  const out: SourceFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir);
    if (entry.isDirectory()) {
      out.push(...tsxFiles(child));
    } else if (entry.name.endsWith('.tsx')) {
      const relative = child.href.slice(WEB_SRC.href.length);
      out.push({ path: `web/src/${relative}`, source: readFileSync(child, 'utf8') });
    }
  }
  return out;
}

describe('RTL layout (T-I18N-02)', () => {
  it('uses logical direction utilities in every web component', () => {
    const files = tsxFiles(WEB_SRC);
    expect(files.length).toBeGreaterThan(0);

    const found: { file: string; utility: string }[] = [];
    for (const { path, source } of files) {
      for (const literal of source.matchAll(STRING_LITERAL)) {
        const text = literal[1] ?? literal[2] ?? literal[3] ?? '';
        for (const match of text.matchAll(PHYSICAL_DIRECTION)) {
          const token = match[0].trim().replace(/^["'`:]/, '');
          const utility = token.replace(/^-/, '');
          if (path.endsWith('MessageList.tsx') && DIRECTION_AWARE_TAIL.has(utility)) continue;
          found.push({ file: path, utility: token });
        }
      }
    }

    expect(found).toEqual([]);
  });
});
