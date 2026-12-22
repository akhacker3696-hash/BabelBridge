/**
 * The interface language, chosen by hand (docs/12 §9.7).
 *
 * "Match my language" is the default and follows the profile, then the browser. Any catalog
 * language can be pinned instead, on this device only.
 */

import { getLanguage } from '@babelbridge/shared';
import { useSyncExternalStore } from 'react';
import { UI_LANGUAGES, useStrings } from '../i18n';
import {
  UI_LANGUAGE_AUTO,
  setUiLanguagePreference,
  subscribeUiLanguage,
  uiLanguagePreference,
} from '../lib/ui-language';

export function UiLanguageSelect(): JSX.Element {
  const strings = useStrings();
  const preference = useSyncExternalStore(
    subscribeUiLanguage,
    uiLanguagePreference,
    uiLanguagePreference,
  );

  return (
    <label className="inline-flex items-center gap-1 text-[11px] text-neutral-600 dark:text-neutral-400">
      <span className="sr-only">{strings.common.uiLanguage}</span>
      <select
        value={preference}
        onChange={(event) => setUiLanguagePreference(event.target.value)}
        className="cursor-pointer rounded-md border-0 bg-transparent px-1 py-0.5 text-[11px] text-neutral-500 hover:text-neutral-900 focus:outline-none dark:text-neutral-400 dark:hover:text-neutral-100"
      >
        <option value={UI_LANGUAGE_AUTO}>{strings.common.uiLanguageAuto}</option>
        {UI_LANGUAGES.map((code) => (
          <option key={code} value={code}>
            {getLanguage(code)?.nativeName ?? code}
          </option>
        ))}
      </select>
    </label>
  );
}
