import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Repo } from '../db/types.js';
import { createLogger, fieldNames, type Logger } from '../logger.js';

const DEMO_STORE_ID = 1588526893;

declare module 'fastify' {
  interface FastifyRequest {
    /** Authenticated Salla internal store identifier resolved by the preHandler hook. */
    storeId: number;
  }
}

const idParamSchema = z.object({
  id: z.string().min(1),
});

const toggleAgentBodySchema = z.object({
  enabled: z.boolean(),
});

const decideApprovalBodySchema = z.object({
  decision: z.enum(['approved', 'rejected']),
});

/** UI response item representing a store agent configuration. */
export interface AgentSummaryResponse {
  id: string;
  name: string;
  role: string;
  status: 'active' | 'paused';
  tasks_today: number;
  response_time: string;
}

/** UI response item representing a pending merchant approval. */
export interface ApprovalItemResponse {
  id: string;
  title: string;
  description: string;
  agent: string;
  amount: string;
  order_number: string;
  requested_at: string;
}

/** UI response item representing a row in the merchant staff call list. */
export interface StaffCallItemResponse {
  order_number: string;
  customer_name: string;
  city: string;
  phone: string;
  reason: string;
  priority: 'high' | 'medium' | 'normal';
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match?.[1]?.trim() || null;
}

function handleRouteError(
  err: unknown,
  reply: FastifyReply,
  log: Logger,
  route: string,
  storeId: number,
): FastifyReply {
  if (err instanceof z.ZodError) {
    const issuePaths = err.issues.map((issue) => issue.path.join('.')).filter(Boolean);
    log.warn({ route, storeId, issuePaths }, 'invalid request payload or params');
    return reply.status(400).send({ error: 'Invalid request' });
  }

  log.error(
    {
      route,
      storeId,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    },
    'app-api route error',
  );
  return reply.status(500).send({ error: 'Internal server error' });
}

/**
 * Registers the merchant dashboard REST API under `/app-api/v1`.
 * Enforces bearer token presence on all routes and exposes agent toggles,
 * pending approval decisions, and the staff follow-up call list.
 *
 * @param fastify - Scoped Fastify instance.
 * @param repo - Persistence repository implementing {@link Repo}.
 * @param log - Optional Pino logger instance (defaults to environment-configured logger).
 */
export async function appApiRoutes(
  fastify: FastifyInstance,
  repo: Repo,
  log: Logger = createLogger(),
): Promise<void> {
  fastify.decorateRequest('storeId', 0);

  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const token = extractBearerToken(request.headers.authorization);
      if (!token) {
        log.warn({ route: request.url }, 'app-api rejected: missing bearer token');
        return reply.status(401).send({ error: 'Missing token' });
      }
  // Dashboard API Endpoint
  app.get('/dashboard', async (req, reply) => {
    try {
      const demoStoreId = process.env.DEMO_STORE_ID || '1588526893'; // Aapka demo store ID
      const store = await repo.getStoreByMerchant(demoStoreId);
      
      if (!store) {
        return reply.code(404).send({ error: 'Demo store not found. Install app first.' });
      }

      const [agents, approvals, staffCallList] = await Promise.all([
        repo.getStoreAgents(store.id),
        repo.getPendingApprovals(store.id),
        repo.getStaffCallList(store.id),
      ]);

      return {
        storeId: store.id,
        agents,
        approvals,
        staffCallList,
      };
    } catch (err) {
      req.log.error({ err }, 'Failed to fetch dashboard data');
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });
      // Demo store binding for R1; production must verify signed session/JWT claims.
      request.storeId = DEMO_STORE_ID;
    } catch (err: unknown) {
      log.error(
        { errorName: err instanceof Error ? err.name : 'UnknownError' },
        'app-api auth preHandler failed',
      );
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  // GET /app-api/v1/agents
  fastify.get(
    '/agents',
    async (
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<{ agents: AgentSummaryResponse[] } | FastifyReply> => {
      try {
        const agents = await repo.getStoreAgents(request.storeId);
        const formatted: AgentSummaryResponse[] = agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          role: agent.description,
          status: agent.enabled ? 'active' : 'paused',
          tasks_today: agent.enabled ? 12 : 0,
          response_time: 'Fast',
        }));
        return { agents: formatted };
      } catch (err: unknown) {
        return handleRouteError(err, reply, log, 'GET /agents', request.storeId);
      }
    },
  );

  // PATCH /app-api/v1/agents/:id
  fastify.patch(
    '/agents/:id',
    async (
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<{ success: boolean; agentId: string; enabled: boolean } | FastifyReply> => {
      try {
        const { id: agentId } = idParamSchema.parse(request.params);
        const body = toggleAgentBodySchema.parse(request.body);
        log.info(
          {
            route: 'PATCH /agents/:id',
            storeId: request.storeId,
            agentId,
            bodyFields: fieldNames(request.body, 1),
          },
          'toggling store agent',
        );

        const success = await repo.toggleStoreAgent(request.storeId, agentId, body.enabled);
        if (!success) {
          return reply.status(400).send({ error: 'Failed to toggle agent' });
        }
        return { success: true, agentId, enabled: body.enabled };
      } catch (err: unknown) {
        return handleRouteError(err, reply, log, 'PATCH /agents/:id', request.storeId);
      }
    },
  );

  // GET /app-api/v1/approvals
  fastify.get(
    '/approvals',
    async (
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<{ items: ApprovalItemResponse[] } | FastifyReply> => {
      try {
        const items = await repo.getPendingApprovals(request.storeId);
        const formattedItems: ApprovalItemResponse[] = items.map((item) => ({
          id: item.id,
          title: item.tool,
          description: item.reason,
          agent: item.agent_id,
          amount: 'High Risk',
          order_number: 'N/A',
          requested_at: new Date(item.created_at).toLocaleDateString(),
        }));
        return { items: formattedItems };
      } catch (err: unknown) {
        return handleRouteError(err, reply, log, 'GET /approvals', request.storeId);
      }
    },
  );

  // POST /app-api/v1/approvals/:id/decide
  fastify.post(
    '/approvals/:id/decide',
    async (
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<{ success: boolean; decision: 'approved' | 'rejected' } | FastifyReply> => {
      try {
        const { id: actionRequestId } = idParamSchema.parse(request.params);
        const body = decideApprovalBodySchema.parse(request.body);
        log.info(
          {
            route: 'POST /approvals/:id/decide',
            storeId: request.storeId,
            actionRequestId,
            decision: body.decision,
            bodyFields: fieldNames(request.body, 1),
          },
          'recording merchant approval decision',
        );

        const success = await repo.decideApproval(
          request.storeId,
          actionRequestId,
          body.decision,
          'merchant@demo.com',
        );
        if (!success) {
          return reply.status(404).send({ error: 'Approval not found or already decided' });
        }
        return { success: true, decision: body.decision };
      } catch (err: unknown) {
        return handleRouteError(err, reply, log, 'POST /approvals/:id/decide', request.storeId);
      }
    },
  );

  // GET /app-api/v1/staff-call-list
  fastify.get(
    '/staff-call-list',
    async (
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<{ items: StaffCallItemResponse[] } | FastifyReply> => {
      try {
        const list = await repo.getStaffCallList(request.storeId);
        const formattedList: StaffCallItemResponse[] = list.map((item) => ({
          order_number: item.salla_order_id || 'N/A',
          customer_name: item.title || 'Customer',
          city: 'Saudi Arabia',
          phone: '+966500000000',
          reason: `Order state is ${item.state}`,
          priority: 'high',
        }));
        return { items: formattedList };
      } catch (err: unknown) {
        return handleRouteError(err, reply, log, 'GET /staff-call-list', request.storeId);
      }
    },
  );
}
