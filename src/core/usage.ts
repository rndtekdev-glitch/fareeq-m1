import type { ManifestLimits } from './manifest.js';

const DEFAULT_UNLIMITED_CAP = 999_999;

/**
 * Current consumption counters for a store or shopper window.
 */
export interface UsageRecord {
  actions: number;
  messages: number;
  llmTokens: number;
}

/**
 * Effective plan-level quota limits for a store.
 */
export interface PlanLimits {
  maxActions: number;
  maxMessages: number;
}

/**
 * Determines whether current usage has reached or exceeded the strictest applicable quota.
 * Per platform policy (Section 8), limits cascade from plan -> store override -> manifest,
 * and the smallest limit always wins.
 *
 * @param usage - Observed action, message, and token counts.
 * @param plan - Effective plan and store-level quota caps.
 * @param manifestLimits - Optional stricter caps defined in the agent manifest.
 * @returns `true` if either the action cap or message cap has been reached.
 */
export function isLimitReached(
  usage: UsageRecord,
  plan: PlanLimits,
  manifestLimits?: ManifestLimits,
): boolean {
  const finalMaxActions = Math.min(
    plan.maxActions,
    manifestLimits?.runs_per_hour || DEFAULT_UNLIMITED_CAP,
  );
  const finalMaxMessages = Math.min(
    plan.maxMessages,
    manifestLimits?.messages_per_shopper_per_day || DEFAULT_UNLIMITED_CAP,
  );

  if (usage.actions >= finalMaxActions) {
    return true;
  }
  if (usage.messages >= finalMaxMessages) {
    return true;
  }
  return false;
}
