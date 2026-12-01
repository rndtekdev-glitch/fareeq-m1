import { FastifyInstance } from 'fastify';
import { z } from 'zod';

// Based on Architecture v0.4 Section 9 (New API routes) and Section 1 (Kill switch)
export async function appApiRoutes(fastify: FastifyInstance) {
  
  // Middleware to check Salla Session Token (Architecture v0.4, Page 3)
  fastify.addHook('preHandler', async (request, reply) => {
    const token = request.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return reply.status(401).send({ error: 'Missing Salla session token' });
    }

    // TODO: In production, call POST /exchange-authority/v1/introspect 
    // to get the store_id from Salla.
    // For now, we mock the store_id for development.
    (request as any).storeId = 1588526893n; 
  });

  // 1. GET /app-api/v1/agents
  fastify.get('/agents', async (request, reply) => {
    const storeId = (request as any).storeId;
    
    // In a real implementation, this queries the DB:
    // SELECT * FROM store_agents WHERE store_id = $1
    return { 
      agents: [
        { id: 'r1-cod-confirmation', name: 'COD Confirmation', enabled: true }
      ] 
    };
  });

  // 2. PATCH /app-api/v1/agents/:id
  fastify.patch('/agents/:id', async (request, reply) => {
    const storeId = (request as any).storeId;
    const agentId = (request.params as any).id;
    
    const schema = z.object({ enabled: z.boolean() });
    const body = schema.parse(request.body);

    // In a real implementation, this updates the DB:
    // UPDATE store_agents SET enabled = $1 WHERE store_id = $2 AND agent_id = $3
    return { success: true, agentId, enabled: body.enabled };
  });

  // 3. POST /app-api/v1/kill-switch
  fastify.post('/kill-switch', async (request, reply) => {
    const storeId = (request as any).storeId;
    
    const schema = z.object({ isOn: z.boolean(), reason: z.string().optional() });
    const body = schema.parse(request.body);

    // In a real implementation, this updates the DB:
    // UPDATE stores SET kill_switch = $1 WHERE id = $2
    // OR INSERT INTO kill_switches (scope, target_id, is_on) VALUES ('store', $2, $1)
    return { success: true, killSwitch: body.isOn };
  });
}