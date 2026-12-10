/** Product limits that both apps must agree on (FR-13, 02-RULES G1). */

/** Hard ceiling for a message body, in characters. Mirrored by MAX_MESSAGE_LENGTH env. */
export const MAX_MESSAGE_LENGTH = 2000;

/** Characters past which the composer shows a counter (UI only). */
export const COUNTER_VISIBLE_AT = 1600;

/** Maximum distinct reader languages translated eagerly per message (ADR-004). */
export const MAX_FANOUT_LANGS = 5;

export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 8;
