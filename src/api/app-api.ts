import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { codManifest } from '../cod/manifest.js';
import { HUMAN_HANDOFF_AGENT_ID } from '../agents/handoff.js';
import { THANK_YOU_AGENT_ID } from '../agents/templates.js';
import type { HandoffSummaryRow, Repo } from '../db/types.js';
import { normalizePhone, type FieldCrypto } from '../lib/crypto.js';
import type { Logger } from '../logger.js';
import type { WhatsAppClient } from '../whatsapp/client.js';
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

const handoffIdParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const staffReplyBodySchema = z.object({
  clientMessageId: z.string().trim().min(8).max(128),
  text: z.string().trim().min(1).max(4000),
});

const handoffSettingsBodySchema = z.object({
  staffPhone: z.union([z.string().trim().max(40), z.literal(''), z.null()]),
});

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
}

export interface StaffCallItemResponse {
  /** Salla order ID, or `null` for an expired approval. */
  order_id: string | null;
  title: string | null;
  source: 'cod_flow' | 'expired_approval';
  reason: string;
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
  wa: WhatsAppClient,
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

  // NEW DASHBOARD ROUTE (Aggregated Data for new UI)
  fastify.get('/dashboard', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const [agents, approvals, staffCallList] = await Promise.all([
        repo.getStoreAgents(request.storeId),
        repo.getPendingApprovals(request.storeId),
        repo.getStaffCallList(request.storeId),
      ]);

      return { agents, approvals, staffCallList };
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
      const { id } = handoffIdParamSchema.parse(request.params);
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
      const { id } = handoffIdParamSchema.parse(request.params);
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
      const { id } = handoffIdParamSchema.parse(request.params);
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
        providerMessageId = await wa.sendText(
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
      const { id } = handoffIdParamSchema.parse(request.params);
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
      return { success: true, staffPhone };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, `PUT /agents/${HUMAN_HANDOFF_AGENT_ID}/settings`, request.storeId);
    }
  });

  // GET /app-api/v1/approvals
  fastify.get('/approvals', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const items = await repo.getPendingApprovals(request.storeId);
      const formattedItems: ApprovalItemResponse[] = items.map((item) => ({
        id: item.id,
        title: item.tool,
        description: item.reason,
        agent: item.agent_id,
        risk: item.risk,
        requested_at: new Date(item.created_at).toISOString(),
      }));
      return { items: formattedItems };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'GET /approvals', request.storeId);
    }
  });

  // POST /app-api/v1/approvals/:id/decide
  fastify.post('/approvals/:id/decide', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id: actionRequestId } = idParamSchema.parse(request.params);
      const body = decideApprovalBodySchema.parse(request.body);
      const success = await repo.decideApproval(request.storeId, actionRequestId, body.decision, request.actor);
      if (!success) return reply.status(404).send({ error: 'Approval not found or already decided' });
      return { success: true, decision: body.decision };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'POST /approvals/:id/decide', request.storeId);
    }
  });

  // GET /app-api/v1/staff-call-list
  fastify.get('/staff-call-list', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const list = await repo.getStaffCallList(request.storeId);
      const formattedList: StaffCallItemResponse[] = list.map((item) => ({
        order_id: item.salla_order_id,
        title: item.title,
        source: item.source,
        reason: item.source === 'cod_flow' ? 'COD order not confirmed' : 'Approval expired',
      }));
      return { items: formattedList };
    } catch (err: unknown) {
      return handleRouteError(err, reply, log, 'GET /staff-call-list', request.storeId);
    }
  });
}