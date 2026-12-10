/**
 * Every request carries a correlation id (02-RULES §7) and, once authenticated, the
 * session user. Declared once here so no handler has to cast to attach them.
 */

import type { SessionUser } from '@babelbridge/shared';

declare global {
  namespace Express {
    interface Request {
      id: string;
      user?: SessionUser;
    }
  }
}

export {};
