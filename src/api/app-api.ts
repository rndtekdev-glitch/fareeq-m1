import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Repo } from '../db/types.js';

export async function appApiRoutes(fastify: FastifyInstance, repo: Repo) {
  fastify.addHook('preHandler', async (request, reply) => {
    const token = request.headers.authorization?.replace('Bearer ', '');
    if (!token) return reply.status(401).send({ error: 'Missing token' });
    (request as any).storeId = 1588526893; // Mock store ID
  });

  // 1. GET /app-api/v1/agents
  fastify.get('/agents', async (request, reply) => {
    const storeId = (request as any).storeId;
    try {
      const agents = await repo.getStoreAgents(storeId);
      // Map to the format the AI-generated frontend expects
      const formatted = agents.map(a => ({
        id: a.id,
        name: a.name,
        role: a.description,
        status: a.enabled ? 'active' : 'paused',
        tasks_today: a.enabled ? 12 : 0, // Mock data for UI
        response_time: 'Fast'
      }));
      return { agents: formatted };
    } catch (err: any) {
      return reply.status(500).send({ error: 'DB Error', details: err.message });
    }
  });

  // 2. PATCH /app-api/v1/agents/:id
  fastify.patch('/agents/:id', async (request, reply) => {
    const storeId = (request as any).storeId;
    const agentId = (request.params as any).id;
    const schema = z.object({ enabled: z.boolean() });
    
    try {
      const body = schema.parse(request.body);
      const success = await repo.toggleStoreAgent(storeId, agentId, body.enabled);
      if (!success) return reply.status(400).send({ error: 'Failed to toggle agent' });
      return { success: true, agentId, enabled: body.enabled };
    } catch (err: any) {
      return reply.status(400).send({ error: 'Invalid request', details: err.message });
    }
  });

  // 3. GET /app-api/v1/approvals
  fastify.get('/approvals', async (request, reply) => {
    const storeId = (request as any).storeId;
    try {
      const items = await repo.getPendingApprovals(storeId);
      const formattedItems = items.map(item => ({
        id: item.id,
        title: item.tool,
        description: item.reason,
        agent: item.agent_id,
        amount: 'High Risk',
        order_number: 'N/A',
        requested_at: new Date(item.created_at).toLocaleDateString()
      }));
      return { items: formattedItems };
    } catch (err: any) {
      return reply.status(500).send({ error: 'DB Error', details: err.message });
    }
  });

  // 4. POST /app-api/v1/approvals/:id/decide
  fastify.post('/approvals/:id/decide', async (request, reply) => {
    const storeId = (request as any).storeId;
    const actionRequestId = (request.params as any).id;
    const schema = z.object({ decision: z.enum(['approved', 'rejected']) });
    
    try {
      const body = schema.parse(request.body);
      const success = await repo.decideApproval(storeId, actionRequestId, body.decision, 'merchant@demo.com');
      if (!success) return reply.status(404).send({ error: 'Approval not found or already decided' });
      return { success: true, decision: body.decision };
    } catch (err: any) {
      return reply.status(400).send({ error: 'Invalid request', details: err.message });
    }
  });

  // 5. GET /app-api/v1/staff-call-list
  fastify.get('/staff-call-list', async (request, reply) => {
    const storeId = (request as any).storeId;
    try {
      const list = await repo.getStaffCallList(storeId);
      const formattedList = list.map(item => ({
        order_number: item.salla_order_id || 'N/A',
        customer_name: item.title || 'Customer',
        city: 'Saudi Arabia',
        phone: '+966500000000',
        reason: `Order state is ${item.state}`,
        priority: 'high'
      }));
      return { items: formattedList };
    } catch (err: any) {
      return reply.status(500).send({ error: 'DB Error', details: err.message });
    }
  });
}