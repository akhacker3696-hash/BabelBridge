/**
 * Client store: partial translation and its failure case (FR-48, Phase 6.1).
 *
 * The promise a reader relies on: a translation that is still growing is draft text, and
 * the moment the server says a language failed, the draft must go. A cut-off sentence kept
 * as if it were the whole message is worse than no translation at all.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { MemberDto, MessageDto, RoomSummaryDto, TranslationDto } from '@babelbridge/shared';
import {
  applyFailedTranslations,
  applyPartial,
  applyTranslations,
  attachRoom,
  getChatState,
  initRoom,
  resetChat,
} from '../../web/src/lib/chat-store.ts';

const ROOM: RoomSummaryDto = {
  id: 'room-1',
  name: 'Release train',
  code: 'AAAA2222',
  defaultLanguage: 'en',
  ownerId: 'user-mira',
  createdAt: '2026-12-13T09:00:00.000Z',
  memberCount: 2,
  provider: 'default',
};

const MEMBERS: MemberDto[] = [
  {
    userId: 'user-mira',
    displayName: 'Mira',
    language: 'en',
    role: 'owner',
    lastReadSeq: 0,
    muted: false,
  },
  {
    userId: 'user-kenji',
    displayName: 'Kenji',
    language: 'ja',
    role: 'member',
    lastReadSeq: 0,
    muted: false,
  },
];

const TEXT = 'The release train leaves on Friday. Please check the changelog before you write.';

const MESSAGE: MessageDto = {
  id: 'message-1',
  roomId: ROOM.id,
  authorId: 'user-mira',
  seq: 1,
  text: TEXT,
  detectedSourceLang: null,
  createdAt: '2026-12-13T09:00:01.000Z',
  editedAt: null,
  translations: {},
};

function translations(): Record<string, TranslationDto> {
  const message = getChatState().messages.find((row) => row.id === MESSAGE.id);
  if (message === undefined) throw new Error('fixture message is missing');
  return message.translations;
}

beforeEach(() => {
  resetChat();
  initRoom(ROOM, MEMBERS);
  attachRoom(ROOM, MEMBERS, [MESSAGE]);
});

describe('chat-store:partial', () => {
  it('grows the translation as parts arrive', () => {
    applyPartial(MESSAGE.id, 'ja', 'リリース列車は金曜日に出発します。');
    expect(translations().ja).toEqual({
      text: 'リリース列車は金曜日に出発します。',
      status: 'translated',
    });

    applyPartial(MESSAGE.id, 'ja', 'リリース列車は金曜日に出発します。変更履歴を確認してください。');
    expect(translations().ja?.text).toBe(
      'リリース列車は金曜日に出発します。変更履歴を確認してください。',
    );
  });

  it('drops the partial and shows the original when the language fails', () => {
    applyPartial(MESSAGE.id, 'ja', 'リリース列車は金曜日に');
    applyFailedTranslations(MESSAGE.id, ['ja']);

    // Not the cut-off sentence: the stored original, clearly marked as a failure.
    expect(translations().ja).toEqual({ text: TEXT, status: 'failed' });
  });

  it('marks a language failed even when no part had arrived', () => {
    applyFailedTranslations(MESSAGE.id, ['ja']);
    expect(translations().ja).toEqual({ text: TEXT, status: 'failed' });
  });

  it('leaves the languages that succeeded alone', () => {
    applyPartial(MESSAGE.id, 'ja', '最初の部分。');
    applyTranslations(MESSAGE.id, { de: { text: 'Die erste Fassung.', status: 'translated' } });

    applyFailedTranslations(MESSAGE.id, ['ja']);

    expect(translations().ja?.status).toBe('failed');
    expect(translations().de).toEqual({ text: 'Die erste Fassung.', status: 'translated' });
  });

  it('never lets a late part undo a failure', () => {
    applyFailedTranslations(MESSAGE.id, ['ja']);
    applyPartial(MESSAGE.id, 'ja', '後から届いた部分。');

    expect(translations().ja).toEqual({ text: TEXT, status: 'failed' });
  });

  it('keeps the failure until a retry succeeds, and a shorter part never shortens text', () => {
    applyFailedTranslations(MESSAGE.id, ['ja']);
    // A background retry that works is the one thing allowed to replace a failure.
    applyTranslations(MESSAGE.id, { ja: { text: '全体の翻訳です。', status: 'translated' } });
    expect(translations().ja).toEqual({ text: '全体の翻訳です。', status: 'translated' });

    applyPartial(MESSAGE.id, 'ja', '短い。');
    expect(translations().ja?.text).toBe('全体の翻訳です。');
  });

  it('ignores events for a message the store does not hold', () => {
    applyPartial('unknown', 'ja', '何か');
    applyFailedTranslations('unknown', ['ja']);
    expect(getChatState().messages).toHaveLength(1);
  });
});
