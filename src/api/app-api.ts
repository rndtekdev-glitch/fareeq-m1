import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { codManifest } from '../cod/manifest.js';
import type { CodService } from '../cod/service.js';
import { HUMAN_HANDOFF_AGENT_ID } from '../agents/handoff.js';
import { THANK_YOU_AGENT_ID } from '../agents/templates.js';
import type { HandoffSummaryRow, PendingApproval, Repo, StaffCallListItem } from '../db/types.js';
import { normalizePhone, type FieldCrypto } from '../lib/crypto.js';
import type { Logger } from '../logger.js';
import { ActionNotRunError, type AgentActions } from '../core/actions.js';
import type { ApprovedActions } from '../core/approvals.js';
import type { SessionSigner } from './session.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Internal store ID of the signed-in session. */
    storeId: number;
    /** Signed-in Salla user, as written to the audit log. */
    actor: string;
  }
}

const idParamSchema = z.object({
  id: z.string().min(1),
});

const toggleAgentBodySchema = z.object({
  enabled: z.boolean(),
});

const reviewLinkBodySchema = z.object({
  reviewLink: z.union([z.string().trim().max(2048).url(), z.literal(''), z.null()])
    .transform((value) => value === '' ? null : value)
    .refine((value) => value === null || new URL(value).protocol === 'https:', 'Review link must use HTTPS'),
});

const decideApprovalBodySchema = z.object({
  decision: z.enum(['approved', 'rejected']),
});

const numericIdParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const approvalIdParamSchema = z.object({ id: z.uuid() });

const resolveCallBodySchema = z.object({
  outcome: z.enum(['confirmed', 'cancel_requested']),
});

const staffReplyBodySchema = z.object({
  clientMessageId: z.string().trim().min(8).max(128),
  text: z.string().trim().min(1).max(4000),
});

const handoffSettingsBodySchema = z.object({
  staffPhone: z.union([z.string().trim().max(40), z.literal(''), z.null()]),
});

const uuidParamSchema = z.object({ id: z.uuid() });

const staffCreateBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  waNumber: z.string().trim().min(1).max(40),
  role: z.string().trim().min(1).max(40).optional(),
});

const staffUpdateBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  waNumber: z.string().trim().min(1).max(40).optional(),
  role: z.string().trim().min(1).max(40).optional(),
}).refine(
  (value) => value.name !== undefined || value.waNumber !== undefined || value.role !== undefined,
  { message: 'At least one field must be supplied' },
);

function formatHandoffSummary(crypto: FieldCrypto, handoff: HandoffSummaryRow, actor: string) {
  return {
    id: handoff.id,
    status: handoff.status,
    customerPhone: crypto.decrypt(handoff.customerPhoneEnc),
    reason: crypto.decrypt(handoff.reasonEnc),
    claimedBy: handoff.claimedBy,
    claimedByMe: handoff.claimedBy === actor,
    claimedAt: handoff.claimedAt?.toISOString() ?? null,
    notificationStatus: handoff.notificationStatus,
    createdAt: handoff.createdAt.toISOString(),
    updatedAt: handoff.updatedAt.toISOString(),
  };
}

export interface AgentSummaryResponse {
  id: string;
  name: string;
  role: string;
  status: 'active' | 'paused';
}

export interface ApprovalItemResponse {
  id: string;
  title: string;
  description: string;
  agent: string;
  risk: string;
  requested_at: string;
  /** What exactly would be done, or `null` when the saved input cannot be read. */
  details: Array<{ label: string; value: string }> | null;
}

export interface StaffCallItemResponse {
  id: string;
  /** Salla order ID, or `null` for an expired approval. */
  order_id: string | null;
  title: string | null;
  source: 'cod_flow' | 'expired_approval' | 'failed_action';
  /** For `failed_action`: `not_done`, or `unclear` when it may have happened. */
  state: string;
  /** What the approval request asked for; `null` for a COD order or unreadable input. */
  details: ApprovalItemResponse['details'];
  reason: string;
  name: string | null;
  /** International digits, e.g. `966500000001`. Only signed-in staff of the store get this. */
  phone: string | null;
  amount: string | null;
  currency: string | null;
  created_at: string;
}

const STOPPED_MESSAGE = 'Fareeq is stopped for safety right now, so nothing was sent. Please try again later.';

function decryptOrNull(crypto: FieldCrypto, value: string | null): string | null {
  if (!value) return null;
  try {
    return crypto.decrypt(value);
  } catch {
    return null;
  }
}

function readDetails(crypto: FieldCrypto, inputEnc: string): ApprovalItemResponse['details'] {
  const text = decryptOrNull(crypto, inputEnc);
  if (text === null) return null;
  try {
    const input: unknown = JSON.parse(text);
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
    return Object.entries(input).map(([label, value]) => ({
      label,
      value: typeof value === 'string' ? value : JSON.stringify(value),
    }));
  } catch {
    return null;
  }
}

function formatApproval(crypto: FieldCrypto, item: PendingApproval): ApprovalItemResponse {
  return {
    id: item.id,
    title: item.tool,
    description: item.reason,
    agent: item.agent_id,
    risk: item.risk,
    requested_at: item.created_at.toISOString(),
    details: readDetails(crypto, item.input_enc),
  };
}

const CALL_REASONS: Record<StaffCallListItem['source'], string> = {
  cod_flow: 'COD order not confirmed',
  expired_approval: 'Approval expired',
  failed_action: 'Approved action not finished',
};

function formatStaffCall(crypto: FieldCrypto, item: StaffCallListItem): StaffCallItemResponse {
  return {
    id: item.id,
    order_id: item.salla_order_id,
    title: item.title,
    source: item.source,
    reason: CALL_REASONS[item.source],
    state: item.state,
    details: item.input_enc ? readDetails(crypto, item.input_enc) : null,
    name: decryptOrNull(crypto, item.first_name_enc),
    phone: decryptOrNull(crypto, item.phone_enc),
    amount: item.total_amount,
    currency: item.currency,
    created_at: item.created_at.toISOString(),
  };
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match?.[1]?.trim() || null;
}

function handleRouteError(err: unknown, reply: FastifyReply, log: Logger, route: string, storeId: number): FastifyReply {
  if (err instanceof z.ZodError) {
    const issuePaths = err.issues.map((issue) => issue.path.join('.')).filter(Boolean);
    log.warn({ route, storeId, issuePaths }, 'invalid request payload or params');
    return reply.status(400).send({ error: 'Invalid request' });
  }
  log.error({ route, storeId, errorName: err instanceof Error ? err.name : 'UnknownError' }, 'app-api route error');
  return reply.status(500).send({ error: 'Internal server error' });
}

export async function appApiRoutes(
  fastify: FastifyInstance,
  repo: Repo,
  demoStoreId: string,
  log: Logger,
  crypto: FieldCrypto,
  actions: AgentActions,
  approved: ApprovedActions,
  cod: CodService,
  signer: SessionSigner,
): Promise<void> {
  fastify.decorateRequest('storeId', 0);
  fastify.decorateRequest('actor', '');

  // Every route below needs a session issued by POST /session (src/api/session.ts).
  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const token = extractBearerToken(request.headers.authorization);
      const claims = token ? signer.verify(token) : null;
      if (!claims || claims.merchantId !== demoStoreId) {
        log.warn({ route: request.routeOptions.url }, 'app-api rejected: no valid session');
        return reply.status(401).send({ error: 'Please sign in from your Salla dashboard' });
      }
      const store = await repo.getStoreByMerchant(claims.merchantId);
      if (store?.status !== 'active') {
        return reply.status(403).send({ error: 'Fareeq is not active for this store' });
      }
      request.storeId = store.id;
      request.actor = `salla:${claims.userId}`;
    } catch (err: unknown) {
      log.error({ errorName: err instanceof Error ? err.name : 'UnknownError' }, 'app-api auth preHandler failed');
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  // Everything the dashboard shows, in one call. It is polled, so it returns open items only.
  fastify.get('/dashboard', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const [agents, approvals, staffCallList, handoffs] = await Promise.all([
        repo.getStoreAgents(request.storeId),
        repo.getPendingApprovals(request.storeId),
        repo.getStaffCallList(request.storeId),
        repo.listHandoffs(request.storeId),
      ]);
      return {
        agents,
        approvals: approvals.map((item) => formatApproval(crypto, item)),
        staffCallList: staffCallList.map((item) => formatStaffCall(crypto, item)),
        handoffs: handoffs
          .filter((handoff) => handoff.status !== 'resolved')
          .map((handoff) => formatHandoffSummary(crypto, handoff, request.actor)),
      };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'GET /dashboard', request.storeId);
    }
  });

  // GET /app-api/v1/agents
  fastify.get('/agents', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const agents = await repo.getStoreAgents(request.storeId);
      const formatted: AgentSummaryResponse[] = agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        role: agent.description,
        status: agent.enabled ? 'active' : 'paused',
      }));
      return { agents: formatted };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'GET /agents', request.storeId);
    }
  });

  // PATCH /app-api/v1/agents/:id
  fastify.patch('/agents/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id: agentId } = idParamSchema.parse(request.params);
      const body = toggleAgentBodySchema.parse(request.body);
      if (agentId !== codManifest.id && agentId !== THANK_YOU_AGENT_ID && agentId !== HUMAN_HANDOFF_AGENT_ID) {
        return reply.status(409).send({ error: 'This agent is not available yet' });
      }
      const success = await repo.toggleStoreAgent(request.storeId, agentId, body.enabled);
      if (!success) return reply.status(400).send({ error: 'Failed to toggle agent' });
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'agent.toggle',
        target: agentId,
        result: body.enabled ? 'on' : 'off',
      });
      return { success: true, agentId, enabled: body.enabled };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'PATCH /agents/:id', request.storeId);
    }
  });

  fastify.get(`/agents/${THANK_YOU_AGENT_ID}/settings`, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return { reviewLink: await repo.getThankYouReviewLink(request.storeId) };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, `GET /agents/${THANK_YOU_AGENT_ID}/settings`, request.storeId);
    }
  });

  fastify.put(`/agents/${THANK_YOU_AGENT_ID}/settings`, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { reviewLink } = reviewLinkBodySchema.parse(request.body);
      await repo.setThankYouReviewLink(request.storeId, reviewLink);
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'agent.settings',
        target: THANK_YOU_AGENT_ID,
        result: reviewLink ? 'review_link_set' : 'review_link_removed',
      });
      return { success: true, reviewLink };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, `PUT /agents/${THANK_YOU_AGENT_ID}/settings`, request.storeId);
    }
  });

  fastify.get('/handoffs', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const handoffs = await repo.listHandoffs(request.storeId);
      return { handoffs: handoffs.map((handoff) => formatHandoffSummary(crypto, handoff, request.actor)) };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'GET /handoffs', request.storeId);
    }
  });

  fastify.get('/handoffs/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = numericIdParamSchema.parse(request.params);
      const handoff = await repo.getHandoff(request.storeId, id);
      if (!handoff) return reply.status(404).send({ error: 'Handoff not found' });
      return {
        handoff: formatHandoffSummary(crypto, handoff, request.actor),
        messages: handoff.messages.map((message) => ({
          id: message.id,
          direction: message.direction,
          sender: message.sender,
          type: message.type,
          text: crypto.decrypt(message.bodyEnc),
          status: message.status,
          createdAt: message.createdAt.toISOString(),
        })),
      };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'GET /handoffs/:id', request.storeId);
    }
  });

  fastify.post('/handoffs/:id/claim', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = numericIdParamSchema.parse(request.params);
      const claimed = await repo.claimHandoff(request.storeId, id, request.actor);
      if (!claimed) return reply.status(409).send({ error: 'Handoff is not available to claim' });
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'handoff.claim',
        target: String(id),
        result: 'assigned',
      });
      return { success: true, claimedBy: request.actor };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'POST /handoffs/:id/claim', request.storeId);
    }
  });

  fastify.post('/handoffs/:id/replies', async (request: FastifyRequest, reply: FastifyReply) => {
    let reservedMessageId: number | null = null;
    let sendAttemptFailed = false;
    try {
      const { id } = numericIdParamSchema.parse(request.params);
      const body = staffReplyBodySchema.parse(request.body);
      const handoff = await repo.getHandoff(request.storeId, id);
      if (!handoff) return reply.status(404).send({ error: 'Handoff not found' });
      if (handoff.status !== 'assigned' || handoff.claimedBy !== request.actor) {
        return reply.status(409).send({ error: 'Claim the handoff before replying' });
      }

      reservedMessageId = await repo.recordConversationMessage({
        storeId: request.storeId,
        conversationId: handoff.conversationId,
        providerMessageId: null,
        idempotencyKey: `staff:${id}:${body.clientMessageId}`,
        direction: 'outbound',
        sender: 'staff',
        type: 'text',
        bodyEnc: crypto.encrypt(body.text),
        status: 'reserved',
      });
      if (reservedMessageId === null) {
        const existing = await repo.getConversationMessageByIdempotencyKey(
          request.storeId,
          `staff:${id}:${body.clientMessageId}`,
        );
        if (existing?.status === 'sent') return { success: true, duplicate: true };
        return reply.status(409).send({
          error: 'A previous reply attempt has an unresolved delivery status; check the conversation before sending again',
        });
      }

      let providerMessageId: string | null;
      try {
        providerMessageId = await actions.sendText(
          { storeId: request.storeId, agentId: HUMAN_HANDOFF_AGENT_ID, target: `handoff:${id}`, staff: request.actor },
          crypto.decrypt(handoff.customerPhoneEnc),
          body.text,
        );
      } catch (err: unknown) {
        await repo.finishConversationMessage(reservedMessageId, 'failed');
        sendAttemptFailed = true;
        throw err;
      }
      // Outside the catch: a failed status write must not report a delivered reply as unsent.
      // The row then stays "reserved", so retrying the same clientMessageId cannot send twice.
      await repo.finishConversationMessage(reservedMessageId, 'sent', providerMessageId);
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'handoff.reply',
        target: String(id),
        result: 'sent',
      });
      return { success: true };
    } catch (err: unknown) {
      if (err instanceof ActionNotRunError) return reply.status(409).send({ error: STOPPED_MESSAGE });
      if (sendAttemptFailed) {
        log.error(
          { route: 'POST /handoffs/:id/replies', storeId: request.storeId, errorName: err instanceof Error ? err.name : 'UnknownError' },
          'handoff reply failed',
        );
        return reply.status(502).send({ error: 'Reply could not be sent to the customer' });
      }
      return handleRouteError(err, reply, log, 'POST /handoffs/:id/replies', request.storeId);
    }
  });

  fastify.post('/handoffs/:id/resolve', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = numericIdParamSchema.parse(request.params);
      const resolved = await repo.resolveHandoff(request.storeId, id, request.actor);
      if (!resolved) return reply.status(409).send({ error: 'Handoff is already resolved or not found' });
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'handoff.resolve',
        target: String(id),
        result: 'automation_resumed',
      });
      return { success: true, status: 'resolved' };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'POST /handoffs/:id/resolve', request.storeId);
    }
  });

  fastify.get(`/agents/${HUMAN_HANDOFF_AGENT_ID}/settings`, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const phoneEnc = await repo.getHandoffStaffPhoneEnc(request.storeId);
      return { staffPhone: phoneEnc ? crypto.decrypt(phoneEnc) : null };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, `GET /agents/${HUMAN_HANDOFF_AGENT_ID}/settings`, request.storeId);
    }
  });

  fastify.put(`/agents/${HUMAN_HANDOFF_AGENT_ID}/settings`, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { staffPhone: rawPhone } = handoffSettingsBodySchema.parse(request.body);
      const staffPhone = rawPhone ? normalizePhone(rawPhone) : null;
      if (rawPhone && !staffPhone) return reply.status(400).send({ error: 'Invalid staff phone number' });
      await repo.setHandoffStaffPhoneEnc(
        request.storeId,
        staffPhone ? crypto.encrypt(staffPhone) : null,
      );
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'agent.settings',
        target: HUMAN_HANDOFF_AGENT_ID,
        result: staffPhone ? 'staff_phone_set' : 'staff_phone_removed',
      });
      return { success: true, staffPhone };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, `PUT /agents/${HUMAN_HANDOFF_AGENT_ID}/settings`, request.storeId);
    }
  });

  const staffRoute = `/agents/${HUMAN_HANDOFF_AGENT_ID}/staff`;

  fastify.get(staffRoute, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const staff = await repo.listHandoffStaff(request.storeId);
      return {
        staff: staff.map((row) => ({
          id: row.id,
          name: crypto.decrypt(row.nameEnc),
          waNumber: crypto.decrypt(row.waNumberEnc),
          role: row.role,
          isActive: row.isActive,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        })),
      };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, `GET ${staffRoute}`, request.storeId);
    }
  });

  fastify.post(staffRoute, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = staffCreateBodySchema.parse(request.body);
      const normalized = normalizePhone(body.waNumber);
      if (!normalized) return reply.status(400).send({ error: 'Invalid staff WhatsApp number' });
      const row = await repo.createHandoffStaff({
        storeId: request.storeId,
        nameEnc: crypto.encrypt(body.name),
        waNumberEnc: crypto.encrypt(normalized),
        waNumberHash: crypto.hashPhone(normalized),
        role: body.role,
      });
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'handoff.staff.create',
        target: row.id,
        result: 'created',
      });
      return {
        success: true,
        staff: {
          id: row.id,
          name: body.name,
          waNumber: normalized,
          role: row.role,
          isActive: row.isActive,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        },
      };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, `POST ${staffRoute}`, request.storeId);
    }
  });

  fastify.patch(`${staffRoute}/:id`, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = uuidParamSchema.parse(request.params);
      const body = staffUpdateBodySchema.parse(request.body);
      let normalized: string | null = null;
      if (body.waNumber !== undefined) {
        normalized = normalizePhone(body.waNumber);
        if (!normalized) return reply.status(400).send({ error: 'Invalid staff WhatsApp number' });
      }
      const row = await repo.updateHandoffStaff(request.storeId, id, {
        nameEnc: body.name !== undefined ? crypto.encrypt(body.name) : undefined,
        waNumberEnc: normalized !== null ? crypto.encrypt(normalized) : undefined,
        waNumberHash: normalized !== null ? crypto.hashPhone(normalized) : undefined,
        role: body.role,
      });
      if (!row) return reply.status(404).send({ error: 'Staff member not found' });
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'handoff.staff.update',
        target: row.id,
        result: 'updated',
      });
      return {
        success: true,
        staff: {
          id: row.id,
          name: crypto.decrypt(row.nameEnc),
          waNumber: crypto.decrypt(row.waNumberEnc),
          role: row.role,
          isActive: row.isActive,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        },
      };
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('already exists')) {
        return reply.status(409).send({ error: err.message });
      }
      return handleRouteError(err, reply, log, `PATCH ${staffRoute}/:id`, request.storeId);
    }
  });

  fastify.delete(`${staffRoute}/:id`, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = uuidParamSchema.parse(request.params);
      const deactivated = await repo.deactivateHandoffStaff(request.storeId, id);
      if (!deactivated) return reply.status(404).send({ error: 'Staff member not found or already inactive' });
      await repo.audit({
        storeId: request.storeId,
        actor: request.actor,
        action: 'handoff.staff.deactivate',
        target: id,
        result: 'deactivated',
      });
      return { success: true };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, `DELETE ${staffRoute}/:id`, request.storeId);
    }
  });

  // GET /app-api/v1/approvals
  fastify.get('/approvals', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const items = await repo.getPendingApprovals(request.storeId);
      return { items: items.map((item) => formatApproval(crypto, item)) };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'GET /approvals', request.storeId);
    }
  });

  // POST /app-api/v1/approvals/:id/decide
  fastify.post('/approvals/:id/decide', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id: actionRequestId } = approvalIdParamSchema.parse(request.params);
      const body = decideApprovalBodySchema.parse(request.body);
      if (body.decision === 'approved') {
        const item = (await repo.getPendingApprovals(request.storeId)).find(({ id }) => id === actionRequestId);
        if (item && !(await actions.isRunning(request.storeId, item.agent_id))) {
          return reply.status(409).send({
            error: 'Fareeq is stopped for safety right now, so it cannot do this. The request is still waiting for you.',
          });
        }
      }
      const success = await repo.decideApproval(request.storeId, actionRequestId, body.decision, request.actor);
      if (!success) return reply.status(404).send({ error: 'Approval not found or already decided' });
      if (body.decision === 'approved') await approved.start(request.storeId, actionRequestId);
      return { success: true, decision: body.decision };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'POST /approvals/:id/decide', request.storeId);
    }
  });

  // GET /app-api/v1/staff-call-list
  fastify.get('/staff-call-list', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const list = await repo.getStaffCallList(request.storeId);
      return { items: list.map((item) => formatStaffCall(crypto, item)) };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'GET /staff-call-list', request.storeId);
    }
  });

  // Staff called the customer about an unconfirmed COD order and save the answer.
  fastify.post('/staff-call-list/cod/:id/resolve', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = numericIdParamSchema.parse(request.params);
      const { outcome } = resolveCallBodySchema.parse(request.body);
      const result = await cod.resolveByStaff(request.storeId, id, outcome, request.actor);
      if (result === 'not_on_list') {
        return reply.status(409).send({ error: 'This order is no longer on the list' });
      }
      if (result === 'stopped') return reply.status(409).send({ error: STOPPED_MESSAGE });
      if (result === 'salla_failed') {
        return reply.status(502).send({ error: 'Salla did not save the answer. The order is still on the list; please try again.' });
      }
      return { success: true, outcome };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'POST /staff-call-list/cod/:id/resolve', request.storeId);
    }
  });

  fastify.post('/staff-call-list/approval/:id/dismiss', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = approvalIdParamSchema.parse(request.params);
      const dismissed =
        (await repo.decideApproval(request.storeId, id, 'expired', request.actor)) ||
        (await repo.closeFailedAction(request.storeId, id, request.actor));
      if (!dismissed) return reply.status(409).send({ error: 'This item is no longer on the list' });
      return { success: true };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'POST /staff-call-list/approval/:id/dismiss', request.storeId);
    }
  });
}
