/**
 * Reason why an execution was halted by a kill switch.
 */
export type KillSwitchReason =
  | 'global_kill_switch'
  | 'store_kill_switch'
  | 'agent_kill_switch';

/**
 * Snapshot of the three-tier kill-switch flags evaluated before any agent action runs.
 */
export interface KillSwitchState {
  /** Emergency platform-wide halt across all stores and agents. */
  global: boolean;
  /** Merchant-level or operator-level halt for a single store. */
  store: boolean;
  /** Halt scoped to a specific agent within a store. */
  agent: boolean;
}

/**
 * Outcome of evaluating {@link KillSwitchState}.
 */
export interface KillSwitchResult {
  killed: boolean;
  reason?: KillSwitchReason;
}

/**
 * Evaluates the three-tier kill-switch hierarchy (`global` -> `store` -> `agent`).
 *
 * @param state - Current kill-switch flags for the platform, store, and agent.
 * @returns An object indicating whether execution is halted and the highest-precedence reason.
 */
export function isKilled(state: KillSwitchState): KillSwitchResult {
  if (state.global) {
    return { killed: true, reason: 'global_kill_switch' };
  }
  if (state.store) {
    return { killed: true, reason: 'store_kill_switch' };
  }
  if (state.agent) {
    return { killed: true, reason: 'agent_kill_switch' };
  }
  return { killed: false };
}
