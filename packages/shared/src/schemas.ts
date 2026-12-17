/**
 * Wire schemas shared by client and server (G1, G2, C-06).
 *
 * Every inbound payload parses one of these with `.strict()`: unknown keys are an
 * error, so a client cannot smuggle `userId`, `seq`, `role` or `translatedText`.
 */

import { z } from 'zod';
import { DEFAULT_LANGUAGE, getLanguage } from './languages.js';
import { RECOVERY_CODE_ALPHABET, normalizeRecoveryCode } from './recovery.js';
import {
  MAX_GLOSSARY_TERMS,
  MAX_GLOSSARY_TERM_LENGTH,
  MAX_MESSAGE_LENGTH,
  MIN_GLOSSARY_TERM_LENGTH,
  PROVIDER_PREFERENCES,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
} from './limits.js';

/** Human copy, kept short; the code travels separately in ERROR_CODES. */
const MSG = {
  displayName: 'Choose a name between 1 and 40 characters.',
  language: 'Choose a language from the list.',
  text: `Messages must be between 1 and ${MAX_MESSAGE_LENGTH} characters.`,
  empty: 'Type a message before sending.',
  control: "That message contains characters we can't display safely.",
  uuid: 'That identifier is not valid.',
} as const;

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/** Bidi overrides and zero-width characters (C-12). */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Share of code points that may be combining marks (C-12). Legitimate text sits far below
 * this: Arabic with full vocalisation lands near 0.4, and emoji that carry a variation
 * selector or a keycap sit at 0.5–0.67. A zalgo flood is almost all marks, so the cap
 * bounds the layout damage without touching real languages.
 */
export const MAX_COMBINING_RATIO = 0.7;

const COMBINING_MARK = /^\p{M}$/u;

/** Combining marks over code points; 0 for empty text. */
export function combiningMarkRatio(input: string): number {
  const points = Array.from(input);
  if (points.length === 0) return 0;
  let marks = 0;
  for (const point of points) if (COMBINING_MARK.test(point)) marks += 1;
  return marks / points.length;
}

/**
 * Drop the marks that would push the text over the ratio cap. Marks go, base characters
 * stay: a flood degrades to readable text instead of rejecting the author's message. The
 * check is greedy from the start, so the survivors are a stable prefix of the input.
 */
function capCombiningMarks(input: string): string {
  if (combiningMarkRatio(input) <= MAX_COMBINING_RATIO) return input;

  const kept: string[] = [];
  let marks = 0;
  for (const point of Array.from(input)) {
    if (COMBINING_MARK.test(point)) {
      if ((marks + 1) / (kept.length + 1) > MAX_COMBINING_RATIO) continue;
      marks += 1;
    }
    kept.push(point);
  }
  return kept.join('');
}

/**
 * NFC, remove characters that can spoof or reorder the UI, normalise newlines, cap
 * combining marks, trim. Case is preserved on purpose: it is semantic in several languages.
 */
export function normalizeText(input: string): string {
  return capCombiningMarks(
    input.normalize('NFC').replace(INVISIBLE, '').replace(/\r\n/g, '\n').trim(),
  );
}

export const DisplayNameSchema = z
  .string()
  .trim()
  .min(1, MSG.displayName)
  .max(40, MSG.displayName)
  .refine((value) => !CONTROL_CHARS.test(value), MSG.control);

export const LanguageCodeSchema = z
  .string()
  .trim()
  .min(2, MSG.language)
  .refine((value) => getLanguage(value) !== undefined, MSG.language);

export const MessageTextSchema = z
  .string()
  .min(1, MSG.empty)
  .max(MAX_MESSAGE_LENGTH, MSG.text)
  .refine((value) => !CONTROL_CHARS.test(value), MSG.control)
  .transform((value) => normalizeText(value))
  .refine((value) => value.length > 0, MSG.empty)
  .refine((value) => value.length <= MAX_MESSAGE_LENGTH, MSG.text);

export const IdSchema = z.string().uuid(MSG.uuid);
/** The idempotency key. A client generates it once per message and reuses it on retry. */
export const ClientIdSchema = IdSchema;

export const SendMessageSchema = z
  .object({
    clientId: ClientIdSchema,
    roomId: z.string().uuid(MSG.uuid),
    text: MessageTextSchema,
    lang: LanguageCodeSchema.optional(),
  })
  .strict();

/** An author replaces the text of one of their own messages (Phase 6.4). */
export const EditMessageSchema = z
  .object({ roomId: IdSchema, messageId: IdSchema, text: MessageTextSchema })
  .strict();

/** An author removes one of their own messages (Phase 6.4). `roomId` is checked, not trusted. */
export const DeleteMessageSchema = z
  .object({ roomId: IdSchema, messageId: IdSchema })
  .strict();

export const JoinRoomSchema = z
  .object({
    roomId: IdSchema,
    // `null` is a cold start; a number is a reconnect asking for what it missed.
    sinceSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  })
  .strict();

export const LeaveRoomSchema = z.object({ roomId: IdSchema }).strict();

/**
 * Presence and typing are room-scoped and carry nothing else: the socket already
 * identifies the user, so a `userId` in the payload would be a spoofing surface.
 */
export const RoomScopedSchema = z.object({ roomId: IdSchema }).strict();
export const TypingSchema = RoomScopedSchema;
export const PresenceHeartbeatSchema = RoomScopedSchema;

/**
 * How far a reader has seen (Phase 6 item 6.7). Only upward: the server ignores a
 * lower number, so a stale tab cannot un-read messages for everyone.
 */
export const ReadRoomSchema = z
  .object({
    roomId: IdSchema,
    upToSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

const ROOM_CODE_PATTERN = new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`);

/** Join codes are case-insensitive on input and canonical (uppercase) on the wire. */
export const RoomCodeSchema = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .refine((value) => ROOM_CODE_PATTERN.test(value), 'That room code is not valid.');

export const MessageHistoryQuerySchema = z
  .object({
    beforeSeq: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const TranslateMessageSchema = z
  .object({
    messageId: z.string().uuid(MSG.uuid),
    targetLang: LanguageCodeSchema,
  })
  .strict();

/** Lowercase handle: the login id. Shown to nobody; the display name is what people see. */
export const HandleSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_]{3,32}$/, 'Use 3–32 letters, numbers or underscores.');

/** Length is the only rule that matters here; never trim or transform a passphrase. */
export const PassphraseSchema = z
  .string()
  .min(10, 'Use at least 10 characters.')
  .max(128, 'Use 128 characters at most.');

export const SignUpSchema = z
  .object({
    handle: HandleSchema,
    passphrase: PassphraseSchema,
    displayName: DisplayNameSchema,
    language: LanguageCodeSchema.default(DEFAULT_LANGUAGE),
  })
  .strict();

export const SignInSchema = z
  .object({ handle: HandleSchema, passphrase: PassphraseSchema })
  .strict();

/**
 * The way back in when the passphrase is forgotten. The code is normalised before the
 * length and alphabet checks, so `abcd efgh…` and `ABCD-EFGH…` are the same code.
 */
export const RecoveryCodeSchema = z
  .string()
  .trim()
  .transform((value) => normalizeRecoveryCode(value))
  .refine(
    (value) =>
      value.length === 16 &&
      [...value].every((character) => RECOVERY_CODE_ALPHABET.includes(character)),
    'That recovery code is not valid.',
  );

export const RecoverAccountSchema = z
  .object({
    handle: HandleSchema,
    recoveryCode: RecoveryCodeSchema,
    newPassphrase: PassphraseSchema,
  })
  .strict();

/** A guest adds credentials to the row it already has, so its rooms stay (ADR-018). */
export const ClaimAccountSchema = z
  .object({ handle: HandleSchema, passphrase: PassphraseSchema })
  .strict();

export const GuestAuthSchema = z
  .object({
    displayName: DisplayNameSchema,
    language: LanguageCodeSchema.default(DEFAULT_LANGUAGE),
  })
  .strict();

export const PatchMeSchema = z
  .object({
    displayName: DisplayNameSchema.optional(),
    language: LanguageCodeSchema.optional(),
  })
  .strict()
  .refine((value) => value.displayName !== undefined || value.language !== undefined, {
    message: 'Change a name or a language.',
  });

/**
 * One room glossary term (Phase 6.2). Terms are sent to nobody: the translation service
 * masks them so the provider sees a token, not the word, and puts them back as written.
 */
export const GlossaryTermSchema = z
  .string()
  .max(MAX_GLOSSARY_TERM_LENGTH, `Glossary terms are ${MAX_GLOSSARY_TERM_LENGTH} characters at most.`)
  .refine((value) => !CONTROL_CHARS.test(value), MSG.control)
  .transform((value) => normalizeText(value))
  .refine(
    (value) => value.length >= MIN_GLOSSARY_TERM_LENGTH,
    `Glossary terms are ${MIN_GLOSSARY_TERM_LENGTH} to ${MAX_GLOSSARY_TERM_LENGTH} characters.`,
  );

/** Owner-only member action (Phase 6.5): `muted` is the state to set, not a toggle. */
export const MuteMemberSchema = z.object({ muted: z.boolean() }).strict();

/** A member flags one message (FR-45, Phase 6.5). The room comes from the URL. */
export const ReportMessageSchema = z
  .object({ reason: z.enum(['spam', 'abuse', 'offensive', 'other']) })
  .strict();

/** The owner sends the whole list; the server replaces what it had (Phase 6.2). */
export const SetGlossarySchema = z
  .object({
    terms: z
      .array(GlossaryTermSchema)
      .max(MAX_GLOSSARY_TERMS, `A room keeps ${MAX_GLOSSARY_TERMS} glossary terms at most.`),
  })
  .strict();

export const CreateRoomSchema = z
  .object({
    name: z.string().trim().min(1, 'Give the room a name.').max(80, 'Room names are 80 characters at most.'),
    defaultLanguage: LanguageCodeSchema.optional(),
  })
  .strict();

/**
 * The owner picks the room's translator (Phase 6.6). `default` means "follow the server";
 * a retired vendor name is not offered, so the enum is the whole list of names.
 */
export const SetRoomSettingsSchema = z
  .object({ provider: z.enum(PROVIDER_PREFERENCES) })
  .strict();

/** A reader flags one existing translation as wrong (Phase 6.6). The room is in the URL. */
export const ReportTranslationSchema = z
  .object({ targetLang: LanguageCodeSchema })
  .strict();

export type SendMessageInput = z.infer<typeof SendMessageSchema>;
export type JoinRoomInput = z.infer<typeof JoinRoomSchema>;
export type LeaveRoomInput = z.infer<typeof LeaveRoomSchema>;
export type RoomScopedInput = z.infer<typeof RoomScopedSchema>;
export type ReadRoomInput = z.infer<typeof ReadRoomSchema>;
export type MessageHistoryQuery = z.infer<typeof MessageHistoryQuerySchema>;
export type TranslateMessageInput = z.infer<typeof TranslateMessageSchema>;
export type GuestAuthInput = z.infer<typeof GuestAuthSchema>;
export type SignUpInput = z.infer<typeof SignUpSchema>;
export type DeleteMessageInput = z.infer<typeof DeleteMessageSchema>;
export type EditMessageInput = z.infer<typeof EditMessageSchema>;
export type SignInInput = z.infer<typeof SignInSchema>;
export type ClaimAccountInput = z.infer<typeof ClaimAccountSchema>;
export type RecoverAccountInput = z.infer<typeof RecoverAccountSchema>;
export type PatchMeInput = z.infer<typeof PatchMeSchema>;
export type CreateRoomInput = z.infer<typeof CreateRoomSchema>;
export type SetGlossaryInput = z.infer<typeof SetGlossarySchema>;
export type MuteMemberInput = z.infer<typeof MuteMemberSchema>;
export type ReportMessageInput = z.infer<typeof ReportMessageSchema>;
export type SetRoomSettingsInput = z.infer<typeof SetRoomSettingsSchema>;
export type ReportTranslationInput = z.infer<typeof ReportTranslationSchema>;

/** Flatten a ZodError into `path: message`, safe for `details.issues` (no input echo). */
export function formatIssues(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}
