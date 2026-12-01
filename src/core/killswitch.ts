export interface KillSwitchState {
  global: boolean;
  store: boolean;
  agent: boolean;
}

export function isKilled(state: KillSwitchState): { killed: boolean; reason?: string } {
  if (state.global) return { killed: true, reason: 'global_kill_switch' };
  if (state.store) return { killed: true, reason: 'store_kill_switch' };
  if (state.agent) return { killed: true, reason: 'agent_kill_switch' };
  return { killed: false };
}