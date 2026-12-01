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
  fastify.get('/agents', async () => {
    return {
      agents: [
        { 
          id: 'r1-cod-confirmation', 
          name: 'COD Confirmation Agent', 
          role: 'Confirms Cash on Delivery orders via WhatsApp',
          status: 'active',
          tasks_today: 12,
          response_time: 'Fast'
        }
      ]
    };
  });

  // 2. GET /app-api/v1/approvals
  fastify.get('/approvals', async (request, reply) => {
    const storeId = (request as any).storeId;
    try {
      const items = await repo.getPendingApprovals(storeId);
      // Map DB fields to UI expected fields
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

  // 3. POST /app-api/v1/approvals/:id/decide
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

  // 4. GET /app-api/v1/staff-call-list
  fastify.get('/staff-call-list', async (request, reply) => {
    const storeId = (request as any).storeId;
    try {
      const list = await repo.getStaffCallList(storeId);
      // Map DB fields to UI expected fields
      const formattedList = list.map(item => ({
        order_number: item.salla_order_id || 'N/A',
        customer_name: item.title || 'Customer', // Using title as placeholder for name
        city: 'Saudi Arabia',
        phone: '+966500000000', // Placeholder phone
        reason: `Order state is ${item.state}`,
        priority: 'high'
      }));
      return { items: formattedList };
    } catch (err: any) {
      return reply.status(500).send({ error: 'DB Error', details: err.message });
    }
  });
}