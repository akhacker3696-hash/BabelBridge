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
import {
  UI_LANGUAGE_AUTO,
  subscribeUiLanguage,
  uiLanguagePreference,
} from '../lib/ui-language';
import ar from './ar.json';
import cs from './cs.json';
import da from './da.json';
import de from './de.json';
import el from './el.json';
import en from './en.json';
import es from './es.json';
import fi from './fi.json';
import fr from './fr.json';
import he from './he.json';
import hi from './hi.json';
import hu from './hu.json';
import id from './id.json';
import it from './it.json';
import ja from './ja.json';
import ko from './ko.json';
import nb from './nb.json';
import nl from './nl.json';
import pl from './pl.json';
import ptBR from './pt-BR.json';
import ptPT from './pt-PT.json';
import ro from './ro.json';
import ru from './ru.json';
import sv from './sv.json';
import th from './th.json';
import tr from './tr.json';
import uk from './uk.json';
import vi from './vi.json';
import zhCN from './zh-CN.json';
import zhTW from './zh-TW.json';

export type Catalog = typeof en;

/**
 * Every catalog, keyed by the canonical language code, in the order of the select. A
 * catalog is complete or it does not compile: `Catalog` is the shape of `en.json`, so a
 * missing key is a typecheck error and not a silent English leak (NFR-08).
 */
const CATALOGS: Readonly<Record<string, Catalog>> = {
  en,
  'pt-BR': ptBR,
  ja,
  es,
  fr,
  de,
  ar,
  it,
  nl,
  pl,
  ru,
  'zh-CN': zhCN,
  hi,
  ko,
  tr,
  cs,
  da,
  el,
  fi,
  he,
  hu,
  id,
  nb,
  'pt-PT': ptPT,
  ro,
  sv,
  th,
  uk,
  vi,
  'zh-TW': zhTW,
};

/** Languages with a full interface catalog: every language in `packages/shared` (T-I18N-01). */
export const UI_LANGUAGES: readonly string[] = Object.keys(CATALOGS);

function resolve(language: string | undefined): string {
  const code = language ?? '';
  if (CATALOGS[code] !== undefined) return code;
  const base = code.split('-')[0] ?? '';
  return CATALOGS[base] !== undefined ? base : 'en';
}

/**
 * The language the interface is in right now: a device-local override if one was set,
 * else the reader's profile language, else the browser's.
 */
export function currentLanguage(): string {
  const chosen = uiLanguagePreference();
  if (chosen !== UI_LANGUAGE_AUTO && CATALOGS[chosen] !== undefined) return chosen;
  return resolve(getSession()?.user.language ?? navigator.language);
}

/** Subscribes to both inputs: a new session and a manual override both change the UI. */
function subscribeUi(onChange: () => void): () => void {
  const stopSession = subscribeSession(onChange);
  const stopOverride = subscribeUiLanguage(onChange);
  return () => {
    stopSession();
    stopOverride();
  };
}

/** Stable snapshot: React gets the same catalog object until the language changes. */
function snapshot(): Catalog {
  return CATALOGS[currentLanguage()] ?? en;
}

/** The active interface language, for `<html lang>` and the document title. */
export function useUiLanguage(): string {
  return useSyncExternalStore(subscribeUi, currentLanguage, currentLanguage);
}

/** The active catalog, for React components. Re-renders when the language changes. */
export function useStrings(): Catalog {
  return useSyncExternalStore(subscribeUi, snapshot, snapshot);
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
