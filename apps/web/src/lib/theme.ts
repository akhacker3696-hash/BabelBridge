/**
 * Light or dark theme, kept on this device like the interface language (docs/12 §9.7).
 *
 * With no saved choice the app follows the operating system. A click stores `light` or
 * `dark` in `localStorage` under `bb.theme` and flips the `dark` class on `<html>`, which
 * is what the `dark:` utilities in `index.css` key on. Nothing here is user or session
 * data, so the security rule about localStorage (05-SECURITY §6) is not touched.
 */

const STORAGE_KEY = 'bb.theme';

export type Theme = 'light' | 'dark';

const listeners = new Set<() => void>();
let chosen: Theme | null = null;

function systemTheme(): Theme {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function storedTheme(): Theme | null {
  const value = window.localStorage.getItem(STORAGE_KEY);
  return value === 'light' || value === 'dark' ? value : null;
}

/** The theme in use now: the saved choice, else the system setting. Read once, kept in memory. */
export function currentTheme(): Theme {
  chosen ??= storedTheme() ?? systemTheme();
  return chosen;
}

function apply(next: Theme): void {
  document.documentElement.classList.toggle('dark', next === 'dark');
}

/** Sets the class before the first render, so a saved dark choice does not flash light. */
export function applyInitialTheme(): void {
  apply(currentTheme());
}

/** Stores the choice and re-renders every subscriber. */
export function setTheme(next: Theme): void {
  chosen = next;
  window.localStorage.setItem(STORAGE_KEY, next);
  apply(next);
  for (const listener of listeners) listener();
}

export function toggleTheme(): void {
  setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
