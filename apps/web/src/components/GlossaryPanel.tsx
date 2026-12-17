/**
 * Room glossary (FR-44, Phase 6.2). Any member reads it; the owner edits it.
 *
 * The list is sent whole on save, so removing a line removes the term. A term is left in
 * the owner's own spelling on purpose: the point is that everybody sees that word.
 */

import { MAX_GLOSSARY_TERMS } from '@babelbridge/shared';
import { useEffect, useState } from 'react';
import { useStrings } from '../i18n';
import { ApiError, fetchGlossary, saveGlossary } from '../lib/api';

type Props = {
  readonly token: string;
  readonly roomId: string;
  readonly isOwner: boolean;
  readonly onClose: () => void;
};

export function GlossaryPanel({ token, roomId, isOwner, onClose }: Props): JSX.Element {
  const strings = useStrings();
  const [terms, setTerms] = useState<string[] | null>(null);
  const [draft, setDraft] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await fetchGlossary(token, roomId);
        if (cancelled) return;
        setTerms(result.terms);
        setDraft(result.terms.join('\n'));
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : strings.glossary.loadFailed);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, roomId, strings.glossary.loadFailed]);

  const save = async (): Promise<void> => {
    setIsSaving(true);
    setError(null);
    setSaved(false);
    try {
      const lines = draft
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
      const result = await saveGlossary(token, roomId, lines);
      // The server normalises (trim, de-dupe, sort); show what it stored, not the draft.
      setTerms(result.terms);
      setDraft(result.terms.join('\n'));
      setSaved(true);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.glossary.saveFailed);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section className="rounded-2xl border border-indigo-100 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-medium">{strings.glossary.title}</p>
          <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400">
            {isOwner ? strings.glossary.hint : strings.glossary.readOnly}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full border border-neutral-200 px-2 py-0.5 text-[10px] font-medium text-neutral-600 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          {strings.common.dismiss}
        </button>
      </div>

      {terms === null && error === null && (
        <p className="mt-2 text-[11px] text-neutral-600 dark:text-neutral-400">
          {strings.glossary.loading}
        </p>
      )}

      {error !== null && (
        <p role="alert" className="mt-2 text-[11px] text-red-700 dark:text-red-400">
          {error}
        </p>
      )}

      {isOwner ? (
        <div className="mt-3">
          <label className="block">
            <span className="sr-only">{strings.glossary.title}</span>
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={5}
              maxLength={MAX_GLOSSARY_TERMS * 61}
              spellCheck={false}
              placeholder={strings.glossary.placeholder}
              className="w-full rounded-lg border border-neutral-300 px-3 py-2 font-mono text-xs outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
            />
          </label>
          <div className="mt-2 flex items-center gap-3">
            <button
              type="button"
              onClick={() => void save()}
              disabled={isSaving || terms === null}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40 dark:bg-indigo-500 dark:hover:bg-indigo-400"
            >
              {isSaving ? strings.glossary.saving : strings.glossary.save}
            </button>
            {saved && (
              <span className="text-[11px] text-emerald-700 dark:text-emerald-400">
                {strings.glossary.saved}
              </span>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-3">
          {terms !== null && terms.length === 0 && (
            <p className="text-[11px] text-neutral-600 dark:text-neutral-400">
              {strings.glossary.empty}
            </p>
          )}
          {terms !== null && terms.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              {terms.map((term) => (
                <li
                  key={term}
                  className="rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                >
                  {term}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
