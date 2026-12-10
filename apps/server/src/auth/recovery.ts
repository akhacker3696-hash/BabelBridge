/**
 * Recovery code generation (Phase 6.3 follow-up).
 *
 * 16 Crockford base32 characters = 80 bits. `randomBytes` is uniform, and masking five
 * bits of a uniform byte is still uniform (256 / 32 = 8), so no rejection loop is needed.
 *
 * The clear text leaves the server exactly once, in the sign-up, claim or recovery
 * response. Only a scrypt hash is stored, in the same format as a passphrase hash.
 */

import { formatRecoveryCode, RECOVERY_CODE_ALPHABET } from '@babelbridge/shared';
import { randomBytes } from 'node:crypto';

const CODE_LENGTH = 16;

export function generateRecoveryCode(): string {
  let code = '';
  for (const byte of randomBytes(CODE_LENGTH)) {
    code += RECOVERY_CODE_ALPHABET[byte & 31];
  }
  return formatRecoveryCode(code);
}
