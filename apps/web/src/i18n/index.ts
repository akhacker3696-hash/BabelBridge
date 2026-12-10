/**
 * UI string catalog (NFR-08, docs/12 §9.7).
 *
 * English is the source of truth (`en.json`); every other catalog must have the same
 * shape, so a missing key is a typecheck error, not a silent English leak.
 *
 * The interface follows the reader: a user who reads Japanese sees a Japanese interface.
 * `useStrings()` subscribes to the session store, so joining, signing in or changing the
 * profile language switches the whole UI without a reload. A visitor with no session gets
 * the best match for their browser language; anything without a catalog falls back to
 * English.
 *
 * Placeholders are `{name}`. An unknown placeholder is left visible rather than rendered
 * as "undefined": a missing value is a bug you can see, not one you ship silently.
 */

import { useSyncExternalStore } from 'react';
import { getSession, subscribeSession } from '../lib/session';
import en from './en.json';
import ja from './ja.json';
import ptBR from './pt-BR.json';

export type Catalog = typeof en;

/** Languages with a full interface catalog. Every other language reads English. */
export const UI_LANGUAGES = ['en', 'pt-BR', 'ja'] as const;

const CATALOGS: Readonly<Record<string, Catalog>> = { en, ja, 'pt-BR': ptBR };

function resolve(browserLanguage: string | undefined): string {
  if (browserLanguage !== undefined && CATALOGS[browserLanguage] !== undefined) {
    return browserLanguage;
  }
  const base = (browserLanguage ?? '').split('-')[0] ?? '';
  if (CATALOGS[base] !== undefined) return base;
  return 'en';
}

let lastCode = '';
let lastCatalog: Catalog = en;

/** The language the interface is in right now: the reader's, else the browser's. */
export function currentLanguage(): string {
  return resolve(getSession()?.user.language ?? navigator.language);
}

/** Stable snapshot: the same object until the language changes, as React requires. */
function snapshot(): Catalog {
  const code = currentLanguage();
  if (code !== lastCode) {
    lastCode = code;
    lastCatalog = CATALOGS[code] ?? en;
  }
  return lastCatalog;
}

/** The active interface language, for `<html lang>` and the document title. */
export function useUiLanguage(): string {
  return useSyncExternalStore(subscribeSession, currentLanguage, currentLanguage);
}

/** The active catalog, for React components. Re-renders when the language changes. */
export function useStrings(): Catalog {
  return useSyncExternalStore(subscribeSession, snapshot, snapshot);
}

/** The active catalog, for helpers that are not components (no re-render). */
export function currentStrings(): Catalog {
  return snapshot();
}

/** Fills `{placeholders}` in a catalog string. */
export function fill(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const value = values[key];
    return value === undefined ? match : String(value);
  });
}
