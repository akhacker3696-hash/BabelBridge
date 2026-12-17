/**
 * A manual interface language, kept on this device (docs/12 §9.7).
 *
 * Without it the interface follows the profile language, so a Brazilian reading English
 * messages cannot get Portuguese menus. The override wins over the profile until it is set
 * back to "match my language"; it is device-local on purpose, like the theme.
 */

const STORAGE_KEY = 'bb.uiLang';

/** Value meaning "follow my profile, then my browser". */
export const UI_LANGUAGE_AUTO = 'auto';

const listeners = new Set<() => void>();
let preference: string | null = null;

/** The chosen interface language, or `auto`. Read once, then kept in memory. */
export function uiLanguagePreference(): string {
  preference ??= window.localStorage.getItem(STORAGE_KEY) ?? UI_LANGUAGE_AUTO;
  return preference;
}

/** Stores the choice and re-renders every subscriber. */
export function setUiLanguagePreference(next: string): void {
  preference = next;
  if (next === UI_LANGUAGE_AUTO) window.localStorage.removeItem(STORAGE_KEY);
  else window.localStorage.setItem(STORAGE_KEY, next);
  for (const listener of listeners) listener();
}

export function subscribeUiLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
