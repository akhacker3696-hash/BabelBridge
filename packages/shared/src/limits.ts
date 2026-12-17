/** Product limits that both apps must agree on (FR-13, 02-RULES G1). */

/** Hard ceiling for a message body, in characters. Mirrored by MAX_MESSAGE_LENGTH env. */
export const MAX_MESSAGE_LENGTH = 2000;

/** Characters past which the composer shows a counter (UI only). */
export const COUNTER_VISIBLE_AT = 1600;

/** Maximum distinct reader languages translated eagerly per message (ADR-004). */
export const MAX_FANOUT_LANGS = 5;

/**
 * Members per room (Phase 6.5). A room is a conversation, not a broadcast channel; the cap
 * keeps fan-out and presence bounded, and gives a reporter a real audience.
 */
export const MAX_ROOM_MEMBERS = 50;

/** A room's own terms are masked before translation (Phase 6.2). Bounded like the fan-out. */
export const MAX_GLOSSARY_TERMS = 50;

/** One term: long enough for "BabelBridge Desktop", short enough to read in a list. */
export const MAX_GLOSSARY_TERM_LENGTH = 60;

/** A one-letter term would mask every occurrence of that letter, so two is the floor. */
export const MIN_GLOSSARY_TERM_LENGTH = 2;

/**
 * Per-room translator choice (Phase 6.6). `default` follows the server's PROVIDER;
 * `deepl` names the only vendor this app talks to. Any other value is refused.
 */
export const PROVIDER_PREFERENCES = ['default', 'deepl'] as const;
export type ProviderPreference = (typeof PROVIDER_PREFERENCES)[number];

export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 8;
