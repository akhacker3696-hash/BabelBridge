/**
 * Recovery codes (Phase 6.3 follow-up): the way back into an account when the
 * passphrase is forgotten. One code per account; it is shown once and replaced on use.
 *
 * Crockford base32: no I, L, O or U, so a code read aloud or copied by hand cannot turn
 * into a different code. Normalisation maps the look-alikes people type anyway.
 */

export const RECOVERY_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_CODE_LENGTH = 16;
/** 16 characters × 5 bits = 80 bits of randomness. */
export const RECOVERY_CODE_GROUP = 4;

/** Uppercase, drop separators, map I/L→1 and O→0. Safe to run on every input. */
export function normalizeRecoveryCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

/** `ABCD-EFGH-JKMN-PQRS` — the display form shown once at sign-up. */
export function formatRecoveryCode(code: string): string {
  return (code.match(new RegExp(`.{1,${RECOVERY_CODE_GROUP}}`, 'g')) ?? []).join('-');
}

/** True for a normalised code: right length, alphabet only. */
export function isRecoveryCode(input: string): boolean {
  if (input.length !== RECOVERY_CODE_LENGTH) return false;
  for (const character of input) {
    if (!RECOVERY_CODE_ALPHABET.includes(character)) return false;
  }
  return true;
}
