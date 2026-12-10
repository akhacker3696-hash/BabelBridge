/**
 * UI string catalog (NFR-08, docs/12 §9.7).
 *
 * Every user-facing string lives in `en.json`; a literal in JSX is a bug. Components read
 * `strings.<area>.<key>` and fill placeholders with `fill()`, so adding a second language
 * later is a new JSON file, not a search for quotes.
 *
 * Placeholders are `{name}`. An unknown placeholder is left visible rather than rendered
 * as "undefined": a missing value is a bug you can see, not one you ship silently.
 */

import en from './en.json';

export const strings = en;

/** Fills `{placeholders}` in a catalog string. */
export function fill(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const value = values[key];
    return value === undefined ? match : String(value);
  });
}
