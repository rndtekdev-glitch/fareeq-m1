import type { Manifest, RiskLevel } from './manifest.js';
import type { ToolDefinition } from './registry.js';
import { isLimitReached, type UsageState } from './usage.js';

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
  /** An approved request waited too long to be run. */
  | 'too_late'
  /** Staff approved it, and the other rules still allow it. */
  | 'approved'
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
  /** A global, store or agent kill switch is on. */
  isKilled: boolean;
  /** Current installation status (`active`, `uninstalled`, or `needs_reauth`). */
  status: StoreStatus;
  /** OAuth scopes granted by the merchant, or `null` when not known. Salla then decides itself. */
  grantedScopes: string[] | null;
}

/** The parts of a tool that the policy looks at. */
export type ToolPolicy = Pick<
  ToolDefinition,
  'name' | 'risk' | 'inputSchema' | 'reversible' | 'moneyRelated' | 'sallaScopes'
> & {
  // A method, so that tools with a typed input fit here. The input is always parsed first.
  bulk?: { countFrom(input: unknown): number };
};

/** What the agent already did, and whether this shopper asked us to stop. */
export interface PolicyUsage extends UsageState {
  shopperOptedOut: boolean;
}

/**
 * `workflow`: a fixed step written in our code, such as the COD message.
 * `suggestion`: anything an AI or a third party proposes.
 * `approved`: a suggestion that staff approved. Steps 1 to 7 are checked again.
 */
export type ActionOrigin = 'workflow' | 'suggestion' | 'approved';

const RISK_LEVELS: readonly RiskLevel[] = ['read', 'low', 'medium', 'high', 'critical'];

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
 * @param tool - Target tool definition being invoked.
 * @param input - Untrusted tool input payload to validate against the tool schema and manifest rules.
 * @param storeState - Current kill switches, store status, and granted OAuth scopes.
 * @param usage - Current usage counts and shopper opt-out flag.
 * @param origin - Who proposed the action. Suggestions get the stricter rules.
 * @returns A {@link DecisionResult} (`run`, `approve`, or `refuse`) with its policy reason.
 */
export function decide(
  manifest: Manifest,
  tool: ToolPolicy,
  input: unknown,
  storeState: StoreState,
  usage: PolicyUsage,
  origin: ActionOrigin = 'suggestion',
): DecisionResult {
  // 1. Global, store, or agent kill switch is enabled
  if (storeState.isKilled) {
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
  let parsedInput: unknown;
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
  const { grantedScopes } = storeState;
  if (tool.sallaScopes && grantedScopes) {
    const missingScope = tool.sallaScopes.find((scope) => !grantedScopes.includes(scope));
    if (missingScope) {
      return { decision: 'refuse', reason: 'scope_missing' };
    }
  }

  // 6. Hourly or per-shopper limit reached
  if (isLimitReached(usage, manifest.limits)) {
    return { decision: 'refuse', reason: 'limit_reached' };
  }

  // 7. Shopper has opted out or lacks messaging consent
  if (usage.shopperOptedOut) {
    return { decision: 'refuse', reason: 'no_consent' };
  }

  if (origin === 'approved') return { decision: 'run', reason: 'approved' };

  // 8. Tool is money-related, irreversible, or high/critical risk -> require merchant approval.
  // A message cannot be unsent, but our own fixed steps may send one.
  if (
    tool.moneyRelated ||
    (!tool.reversible && origin !== 'workflow') ||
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
