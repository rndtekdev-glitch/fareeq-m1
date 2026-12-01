import { z } from 'zod';

export const ManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,48}$/),
  version: z.string(),
  kind: z.enum(['builtin', 'template', 'custom', 'external']),
  name: z.object({ en: z.string(), ar: z.string() }),
  description: z.object({ en: z.string(), ar: z.string() }).optional(),
  owner: z.string().optional(),
  triggers: z.array(z.object({ event: z.string(), filter: z.record(z.string(), z.any()).optional() })).min(1),
  tools: z.array(z.object({
    name: z.string(),
    max_per_run: z.number().optional(),
    allowed_values: z.record(z.string(), z.array(z.string())).optional()
  })),
  approvals: z.array(z.object({ tool: z.string(), mode: z.string() })).optional(),
  risk_ceiling: z.enum(['read', 'low', 'medium', 'high', 'critical']),
  data_access: z.object({ customer_fields: z.array(z.string()), retention_days: z.number() }),
  limits: z.object({
    runs_per_hour: z.number().optional(),
    llm_tokens_per_day: z.number().optional(),
    messages_per_shopper_per_day: z.number().optional(),
  }).optional(),
  channels: z.array(z.string()),
  config_schema: z.record(z.string(), z.any()).optional(),
});

export type Manifest = z.infer<typeof ManifestSchema>;
export function validateManifest(data: unknown): Manifest { return ManifestSchema.parse(data); }