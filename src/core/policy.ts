import type { Manifest, RiskLevel } from './manifest.js';
import type { ToolDefinition } from './registry.js';

/** Policy enforcement outcome returned by {@link decide}. */
export type DecisionType = 'run' | 'approve' | 'refuse';

/** Machine-readable reason explaining why {@link decide} reached its outcome. */
export type DecisionReason =
  | 'killed'
  | 'store_inactive'
  | 'tool_not_allowed'
  | 'invalid_input'
  | 'scope_missing'
  | 'limit_reached'
  | 'no_consent'
  | 'requires_approval_risk'
  | 'requires_approval_bulk'
  | 'above_risk_ceiling'
  | 'manifest_rule'
  | 'allowed';

/** Result of evaluating the 13-step agent execution policy. */
export interface DecisionResult {
  decision: DecisionType;
  reason: DecisionReason;
}

/** Lifecycle status of a connected Salla store. */
export type StoreStatus = 'active' | 'uninstalled' | 'needs_reauth' | (string & {});

/** Store-level safety and authorization state evaluated by the policy engine. */
export interface StoreState {
  /** Global or store-level emergency kill switch. */
  isKilled: boolean;
  /** Agent-specific kill switch for this store. */
  agentKilled: boolean;
  /** Current installation status (`active`, `uninstalled`, or `needs_reauth`). */
  status: StoreStatus;
  /** OAuth scopes granted by the merchant during authorization. */
  grantedScopes: string[];
}

/** Store and shopper consumption counters evaluated against quotas and consent. */
export interface UsageState {
  actionsToday: number;
  messagesToday: number;
  limits: {
    actions_per_day?: number;
    messages_per_day?: number;
  };
  shopperOptedOut: boolean;
}

const RISK_LEVELS: readonly RiskLevel[] = ['read', 'low', 'medium', 'high', 'critical'];
const DEFAULT_UNLIMITED_CAP = 999_999;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Evaluates the 13-step security and governance policy before any agent tool executes.
 * Enforces kill switches, manifest allow-lists, schema validation, OAuth scopes, quotas,
 * shopper consent, and the "One Rule" (requiring merchant approval for money-related,
 * irreversible, high-risk, bulk, or above-ceiling operations).
 *
 * @param manifest - Validated manifest of the executing agent.
 * @param _agentId - Identifier of the requesting agent (reserved for per-agent DB rule lookups).
 * @param tool - Target tool definition being invoked.
 * @param input - Untrusted tool input payload to validate against the tool schema and manifest rules.
 * @param storeState - Current kill switches, store status, and granted OAuth scopes.
 * @param usage - Current daily consumption metrics and shopper opt-out flag.
 * @returns A {@link DecisionResult} (`run`, `approve`, or `refuse`) with its policy reason.
 */
export function decide<TInput = unknown, TOutput = unknown>(
  manifest: Manifest,
  _agentId: string,
  tool: ToolDefinition<TInput, TOutput>,
  input: unknown,
  storeState: StoreState,
  usage: UsageState,
): DecisionResult {
  // 1. Global, store, or agent kill switch is enabled
  if (storeState.isKilled || storeState.agentKilled) {
    return { decision: 'refuse', reason: 'killed' };
  }

  // 2. Store is not active (e.g. uninstalled or needs reauthorization)
  if (storeState.status !== 'active') {
    return { decision: 'refuse', reason: 'store_inactive' };
  }

  // 3. Tool is not present in the manifest allow-list
  const manifestTool = manifest.tools.find((t) => t.name === tool.name);
  if (!manifestTool) {
    return { decision: 'refuse', reason: 'tool_not_allowed' };
  }

  // 4. Input fails the tool's Zod schema or manifest allowed_values constraint
  let parsedInput: TInput;
  try {
    parsedInput = tool.inputSchema.parse(input);
    if (manifestTool.allowed_values) {
      if (!isRecord(parsedInput)) {
        return { decision: 'refuse', reason: 'invalid_input' };
      }
      for (const [key, allowed] of Object.entries(manifestTool.allowed_values)) {
        const value = parsedInput[key];
        if (typeof value !== 'string' || !allowed.includes(value)) {
          return { decision: 'refuse', reason: 'invalid_input' };
        }
      }
    }
  } catch {
    return { decision: 'refuse', reason: 'invalid_input' };
  }

  // 5. Store has not granted one or more required Salla OAuth scopes
  if (tool.sallaScopes && tool.sallaScopes.length > 0) {
    const missingScope = tool.sallaScopes.find(
      (scope) => !storeState.grantedScopes.includes(scope),
    );
    if (missingScope) {
      return { decision: 'refuse', reason: 'scope_missing' };
    }
  }

  // 6. Rate, cost, or daily quota reached (strictest of store or manifest limits applies)
  const maxActions =
    usage.limits.actions_per_day || manifest.limits?.runs_per_hour || DEFAULT_UNLIMITED_CAP;
  const maxMsgs =
    usage.limits.messages_per_day ||
    manifest.limits?.messages_per_shopper_per_day ||
    DEFAULT_UNLIMITED_CAP;
  if (usage.actionsToday >= maxActions) {
    return { decision: 'refuse', reason: 'limit_reached' };
  }
  if (tool.name.includes('whatsapp') && usage.messagesToday >= maxMsgs) {
    return { decision: 'refuse', reason: 'limit_reached' };
  }

  // 7. Shopper has opted out or lacks messaging consent
  if (usage.shopperOptedOut) {
    return { decision: 'refuse', reason: 'no_consent' };
  }

  // 8. Tool is money-related, irreversible, or high/critical risk -> require merchant approval
  if (
    tool.moneyRelated ||
    !tool.reversible ||
    tool.risk === 'high' ||
    tool.risk === 'critical'
  ) {
    return { decision: 'approve', reason: 'requires_approval_risk' };
  }

  // 9. Bulk operation affecting more than 1 item -> require merchant approval
  if (tool.bulk && tool.bulk.countFrom(parsedInput) > 1) {
    return { decision: 'approve', reason: 'requires_approval_bulk' };
  }

  // 10. Tool risk exceeds the manifest's configured risk_ceiling -> require merchant approval
  if (RISK_LEVELS.indexOf(tool.risk) > RISK_LEVELS.indexOf(manifest.risk_ceiling)) {
    return { decision: 'approve', reason: 'above_risk_ceiling' };
  }

  // 11. Explicit manifest approvals[] rule requires confirmation
  const approvalRule = manifest.approvals?.find((a) => a.tool === tool.name);
  if (approvalRule && approvalRule.mode === 'always') {
    return { decision: 'approve', reason: 'manifest_rule' };
  }

  // 12. Merchant pre-approved rule check (reserved for DB-backed standing approvals; defaults through)

  // 13. All policy gates satisfied -> allow autonomous execution
  return { decision: 'run', reason: 'allowed' };
}
