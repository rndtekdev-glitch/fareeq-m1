import type { ManifestLimits } from './manifest.js';

/** What one agent already did for one store. */
export interface UsageState {
  /** Actions started in the last hour, including failed ones. */
  runsLastHour: number;
  /** Messages this agent started with this shopper in the last 24 hours. Failed sends do not count. */
  messagesToShopper: number;
}

/** `true` when the next action would go over one of the agent's manifest limits. */
export function isLimitReached(usage: UsageState, limits: ManifestLimits | undefined): boolean {
  return (
    usage.runsLastHour >= (limits?.runs_per_hour ?? Infinity) ||
    usage.messagesToShopper >= (limits?.messages_per_shopper_per_day ?? Infinity)
  );
}
