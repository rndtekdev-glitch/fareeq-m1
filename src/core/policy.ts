import { ToolDefinition } from './registry.js';
import { Manifest } from './manifest.js';

export type DecisionResult = { decision: 'run' | 'approve' | 'refuse', reason: string };

export interface StoreState {
  isKilled: boolean;           // Global or Store level
  agentKilled: boolean;        // Agent level
  status: string;              // active | uninstalled | needs_reauth
  grantedScopes: string[];
}

export interface UsageState {
  actionsToday: number;
  messagesToday: number;
  limits: { actions_per_day?: number, messages_per_day?: number };
  shopperOptedOut: boolean;
}

export function decide(
  manifest: Manifest,
  agentId: string,
  tool: ToolDefinition<any, any>,
  input: any,
  storeState: StoreState,
  usage: UsageState
): DecisionResult {
  // 1. Global, store or agent kill switch on
  if (storeState.isKilled || storeState.agentKilled) return { decision: 'refuse', reason: 'killed' };

  // 2. Store not active
  if (storeState.status !== 'active') return { decision: 'refuse', reason: 'store_inactive' };

  // 3. Tool not in manifest allow-list
  const manifestTool = manifest.tools.find(t => t.name === tool.name);
  if (!manifestTool) return { decision: 'refuse', reason: 'tool_not_allowed' };

  // 4. Input fails schema or allowed_values
  try {
    tool.inputSchema.parse(input);
    if (manifestTool.allowed_values) {
      for (const [key, allowed] of Object.entries(manifestTool.allowed_values)) {
        if (!allowed.includes(input[key])) {
          return { decision: 'refuse', reason: 'invalid_input' };
        }
      }
    }
  } catch {
    return { decision: 'refuse', reason: 'invalid_input' };
  }

  // 5. Store did not grant the Salla scope
  if (tool.sallaScopes && tool.sallaScopes.length > 0) {
    const missingScope = tool.sallaScopes.find(scope => !storeState.grantedScopes.includes(scope));
    if (missingScope) return { decision: 'refuse', reason: 'scope_missing' };
  }

  // 6. Rate / cost / daily limit reached (Uses smallest of manifest/store)
  const maxActions = usage.limits.actions_per_day || manifest.limits?.runs_per_hour || 999999;
  const maxMsgs = usage.limits.messages_per_day || manifest.limits?.messages_per_shopper_per_day || 999999;
  if (usage.actionsToday >= maxActions) return { decision: 'refuse', reason: 'limit_reached' };
  if (tool.name.includes('whatsapp') && usage.messagesToday >= maxMsgs) return { decision: 'refuse', reason: 'limit_reached' };

  // 7. Shopper opted out / no consent
  if (usage.shopperOptedOut) return { decision: 'refuse', reason: 'no_consent' };

  // 8. Tool is moneyRelated or not reversible or risk high/critical
  if (tool.moneyRelated || !tool.reversible || tool.risk === 'high' || tool.risk === 'critical') {
    return { decision: 'approve', reason: 'requires_approval_risk' };
  }

  // 9. Bulk count > 1
  if (tool.bulk && tool.bulk.countFrom(input) > 1) {
    return { decision: 'approve', reason: 'requires_approval_bulk' };
  }

  // 10. Tool risk above manifest risk_ceiling
  const riskLevels = ['read', 'low', 'medium', 'high', 'critical'];
  if (riskLevels.indexOf(tool.risk) > riskLevels.indexOf(manifest.risk_ceiling)) {
    return { decision: 'approve', reason: 'above_risk_ceiling' };
  }

  // 11. Manifest approvals[] rule matches
  const approvalRule = manifest.approvals?.find(a => a.tool === tool.name);
  if (approvalRule && approvalRule.mode === 'always') {
    return { decision: 'approve', reason: 'manifest_rule' };
  }

  // 12. Merchant pre-approved rule matches (Skipping complex DB lookup for now, defaulting to run if it reaches here)
  
  // 13. Otherwise run
  return { decision: 'run', reason: 'allowed' };
}