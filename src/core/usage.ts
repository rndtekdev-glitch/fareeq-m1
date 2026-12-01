export interface UsageRecord {
  actions: number;
  messages: number;
  llmTokens: number;
}

export interface PlanLimits {
  maxActions: number;
  maxMessages: number;
}

// Returns true if limit is reached
export function isLimitReached(usage: UsageRecord, plan: PlanLimits, manifestLimits?: any): boolean {
  // Spec section 8: limits come from plan -> store override -> manifest. The smallest wins.
  const finalMaxActions = Math.min(plan.maxActions, manifestLimits?.runs_per_hour || 999999);
  const finalMaxMessages = Math.min(plan.maxMessages, manifestLimits?.messages_per_shopper_per_day || 999999);

  if (usage.actions >= finalMaxActions) return true;
  if (usage.messages >= finalMaxMessages) return true;
  return false;
}