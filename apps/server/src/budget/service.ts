/**
 * Character budget (FR-28, 05-SECURITY C-15).
 *
 * Checked *before* a provider call, incremented *after* a successful one, by the
 * provider's own billed characters. At the cap the message still arrives: the reader
 * gets the original and a neutral "paused" state, never an error (G5).
 *
 * The global daily cap is checked first: it is the one that protects the account from
 * a crowd, while the per-user cap protects it from one person.
 */

import type { Logger } from '../logger.js';
import type { UsageCounter } from './counter.js';
import {
  USAGE_TTL_SECONDS,
  WARNING_TTL_SECONDS,
  globalDayKey,
  globalDayResetsAt,
  userMonthKey,
  userMonthResetsAt,
  warningKey,
} from './keys.js';

export type BudgetScope = 'user' | 'global';

export type BudgetLimits = {
  readonly guestMonthlyChars: number;
  readonly userMonthlyChars: number;
  readonly globalDailyChars: number;
};

export type BudgetDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly scope: BudgetScope;
      readonly usedChars: number;
      readonly capChars: number;
      readonly resetsAt: string;
    };

export type BudgetWarning = {
  readonly scope: BudgetScope;
  readonly usedChars: number;
  readonly capChars: number;
  readonly resetsAt: string;
};

export type BudgetService = {
  /** `chars` is the text length being spent, before the provider bills anything. */
  canSpend(input: { userId: string; isGuest: boolean; chars: number }): Promise<BudgetDecision>;
  record(input: { userId: string; chars: number }): Promise<void>;
  /** At most one warning per user per hour, and only at ≥ 80 % (FR-28). */
  claimWarning(input: { userId: string; isGuest: boolean }): Promise<BudgetWarning | null>;
  usage(input: {
    userId: string;
    isGuest: boolean;
  }): Promise<{
    readonly monthUsedChars: number;
    readonly monthCapChars: number;
    readonly globalUsedChars: number;
    readonly globalCapChars: number;
  }>;
  /** For `/healthz`; null is not possible, a failed read throws. */
  globalUsedToday(): Promise<number>;
};

const WARN_RATIO = 0.8;

type Snapshot = {
  readonly at: Date;
  readonly userUsed: number;
  readonly userCap: number;
  readonly globalUsed: number;
  readonly globalCap: number;
};

export function createBudgetService(deps: {
  counter: UsageCounter;
  limits: BudgetLimits;
  logger: Logger;
  clock?: () => Date;
}): BudgetService {
  const { counter, limits, logger } = deps;
  const now = deps.clock ?? ((): Date => new Date());

  const capFor = (isGuest: boolean): number =>
    isGuest ? limits.guestMonthlyChars : limits.userMonthlyChars;

  const snapshot = async (userId: string, isGuest: boolean): Promise<Snapshot> => {
    const at = now();
    const [userUsed, globalUsed] = await Promise.all([
      counter.read(userMonthKey(userId, at)),
      counter.read(globalDayKey(at)),
    ]);
    return { at, userUsed, userCap: capFor(isGuest), globalUsed, globalCap: limits.globalDailyChars };
  };

  return {
    async canSpend(input) {
      if (input.chars <= 0) return { allowed: true };
      const state = await snapshot(input.userId, input.isGuest);

      if (state.globalUsed + input.chars > state.globalCap) {
        return {
          allowed: false,
          scope: 'global',
          usedChars: state.globalUsed,
          capChars: state.globalCap,
          resetsAt: globalDayResetsAt(state.at).toISOString(),
        };
      }

      if (state.userUsed + input.chars > state.userCap) {
        return {
          allowed: false,
          scope: 'user',
          usedChars: state.userUsed,
          capChars: state.userCap,
          resetsAt: userMonthResetsAt(state.at).toISOString(),
        };
      }

      return { allowed: true };
    },

    async record(input) {
      if (input.chars <= 0) return;
      const at = now();
      await Promise.all([
        counter.add(userMonthKey(input.userId, at), input.chars, USAGE_TTL_SECONDS),
        counter.add(globalDayKey(at), input.chars, USAGE_TTL_SECONDS),
      ]);
    },

    async claimWarning(input) {
      const state = await snapshot(input.userId, input.isGuest);

      const userRatio = state.userCap > 0 ? state.userUsed / state.userCap : 0;
      const globalRatio = state.globalCap > 0 ? state.globalUsed / state.globalCap : 0;

      let warning: BudgetWarning | null = null;
      if (userRatio >= WARN_RATIO) {
        warning = {
          scope: 'user',
          usedChars: state.userUsed,
          capChars: state.userCap,
          resetsAt: userMonthResetsAt(state.at).toISOString(),
        };
      } else if (globalRatio >= WARN_RATIO) {
        warning = {
          scope: 'global',
          usedChars: state.globalUsed,
          capChars: state.globalCap,
          resetsAt: globalDayResetsAt(state.at).toISOString(),
        };
      }

      if (warning === null) return null;

      const claimed = await counter.claim(warningKey(input.userId), WARNING_TTL_SECONDS);
      if (!claimed) return null;

      logger.info('budget.warning', {
        scope: warning.scope,
        usedChars: warning.usedChars,
        capChars: warning.capChars,
      });
      return warning;
    },

    async globalUsedToday() {
      return counter.read(globalDayKey(now()));
    },

    async usage(input) {
      const state = await snapshot(input.userId, input.isGuest);
      return {
        monthUsedChars: state.userUsed,
        monthCapChars: state.userCap,
        globalUsedChars: state.globalUsed,
        globalCapChars: state.globalCap,
      };
    },
  };
}
