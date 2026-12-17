/**
 * UI catalogs (NFR-08, FR-41, Phase 6.11).
 *
 * A catalog that loses a key, a value, or a `{placeholder}` is worse than no catalog: the
 * reader gets a hole in the interface or a sentence with a raw `{language}` in it. English
 * is the source of truth, so every other catalog is compared against it key by key.
 *
 * The web app has no test runner, so this suite lives here and reads the JSON by path
 * (the same pattern as `chat-store.test.ts`). The language list comes from the shared
 * table, so a new language fails this suite until it has a catalog.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { LANGUAGES } from '@babelbridge/shared';
import { describe, expect, it } from 'vitest';

const CODES = LANGUAGES.map((language) => language.code);
const CATALOG_DIR = new URL('../../web/src/i18n/', import.meta.url);

type Tree = { readonly [key: string]: Tree | string };

function readCatalog(code: string): Tree {
  const parsed: unknown = JSON.parse(readFileSync(new URL(`${code}.json`, CATALOG_DIR), 'utf8'));
  expect(isTree(parsed), `${code}.json is an object of objects`).toBe(true);
  return parsed as Tree;
}

function isTree(value: unknown): value is Tree {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(
    (child) => typeof child === 'string' || isTree(child),
  );
}

/** Flattens a catalog to `section.key` → text, so two catalogs compare as flat maps. */
function flatten(node: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(node)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (typeof value === 'string') {
      out.set(path, value);
    } else {
      for (const [nested, text] of flatten(value, path)) out.set(nested, text);
    }
  }
  return out;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? '').sort();
}

const english = flatten(readCatalog('en'));

describe('ui catalogs', () => {
  it.each(CODES)('%s matches en.json', (code) => {
    const catalog = flatten(readCatalog(code));
    const missing = [...english.keys()].filter((key) => !catalog.has(key));
    const extra = [...catalog.keys()].filter((key) => !english.has(key));
    const blank = [...catalog]
      .filter(([, text]) => text.trim() === '')
      .map(([key]) => key);
    // A dropped `{language}` leaves the value out of the sentence; an invented one leaves
    // a raw `{foo}` on screen. Both are translation defects, not cosmetic ones.
    const mismatched = [...english]
      .filter(([key, text]) => {
        const translated = catalog.get(key);
        return (
          translated !== undefined &&
          placeholders(translated).join(',') !== placeholders(text).join(',')
        );
      })
      .map(([key]) => key);
    const name = catalog.get('app.name');

    expect({ code, missing, extra, blank, mismatched, name }).toEqual({
      code,
      missing: [],
      extra: [],
      blank: [],
      mismatched: [],
      name: 'SignBridge',
    });
  });
});

describe('ui catalogs: wiring', () => {
  it('ships one file per supported language and imports each one', () => {
    const files = readdirSync(CATALOG_DIR)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length));
    const index = readFileSync(new URL('index.ts', CATALOG_DIR), 'utf8');
    const unwired = CODES.filter((code) => !index.includes(`from './${code}.json'`));

    expect({ files: files.sort(), unwired }).toEqual({ files: [...CODES].sort(), unwired: [] });
  });
});
