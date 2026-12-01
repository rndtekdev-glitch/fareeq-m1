import { describe, it, expect } from 'vitest';
import { validateManifest } from '../src/core/manifest.js';
import { decide } from '../src/core/policy.js';
import { addTagTool } from '../src/agent-tools/salla.order.add_tag.js';

describe('Core Policy Engine', () => {
  it('should refuse an invalid manifest', () => {
    expect(() => validateManifest({ id: 'invalid' })).toThrow();
  });

  it('should refuse tool if scope is missing', () => {
    const validManifest = validateManifest({
      id: 'r1-cod', version: '1.0.0', kind: 'builtin', name: { en: 'COD', ar: 'COD' },
      triggers: [{ event: 'order.created' }], tools: [{ name: 'salla.order.add_tag' }],
      risk_ceiling: 'low', data_access: { customer_fields: [], retention_days: 90 }, channels: ['whatsapp']
    });

    const result = decide(
      validManifest, 'r1-cod', addTagTool, { order_id: '123', tag_name: 'COD-confirmed' },
      { isKilled: false, agentKilled: false, status: 'active', grantedScopes: [] }, // Missing orders.read_write
      { actionsToday: 0, messagesToday: 0, limits: {}, shopperOptedOut: false }
    );

    expect(result.decision).toBe('refuse');
    expect(result.reason).toBe('scope_missing');
  });
});