/**
 * Light/dark switch. It shows the theme in use and flips it on click; the choice is
 * saved in this browser only (lib/theme.ts).
 */

import { useSyncExternalStore } from 'react';
import { useStrings } from '../i18n';
import { currentTheme, subscribeTheme, toggleTheme } from '../lib/theme';

export function ThemeToggle(): JSX.Element {
  const strings = useStrings();
  const theme = useSyncExternalStore(subscribeTheme, currentTheme, currentTheme);
  const isDark = theme === 'dark';

  return (
    <button
      type="button"
      aria-label={strings.common.theme}
      aria-pressed={isDark}
      onClick={toggleTheme}
      className="cursor-pointer rounded-md border-0 bg-transparent px-1 py-0.5 text-[11px] text-neutral-500 hover:text-neutral-900 focus:outline-none dark:text-neutral-400 dark:hover:text-neutral-100"
    >
      {isDark ? strings.common.themeDark : strings.common.themeLight}
    </button>
  );
}
