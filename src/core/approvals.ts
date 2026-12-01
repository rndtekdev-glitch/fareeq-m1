import { z } from 'zod';
import { ToolDefinition } from './registry.js';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'executing' | 'executed' | 'failed';

export interface ApprovalItem {
  id: string;               // UUID of the approval
  storeId: bigint;
  agentId: string;
  toolName: string;
  inputData: any;           // The exact input to execute upon approval
  summary: { ar: string; en: string };
  risk: string;
  status: ApprovalStatus;
  requestedAt: Date;
  expiresAt: Date;          // Default 24h; COD related 6h
  decidedBy?: string;
  decidedAt?: Date;
  idempotencyKey: string;   // "approval:<id>"
}

export interface ApprovalQueue {
  // Creates a new approval and sends notification (WhatsApp/Embedded Page)
  createApproval(
    storeId: bigint,
    agentId: string,
    tool: ToolDefinition<any, any>,
    input: any,
    locale: 'ar' | 'en'
  ): Promise<ApprovalItem>;

  // Ekremah's WhatsApp buttons will call this when merchant clicks Approve/Reject
  handleDecision(
    approvalId: string,
    decision: 'approved' | 'rejected',
    decidedBy: string,
    channel: string
  ): Promise<void>;

  // Called by background worker to expire old requests
  expireStaleApprovals(): Promise<void>;
}

// Skeleton implementation for testing the interface
export class CoreApprovalQueue implements ApprovalQueue {
  async createApproval(storeId: bigint, agentId: string, tool: ToolDefinition<any, any>, input: any, locale: 'ar' | 'en'): Promise<ApprovalItem> {
    // Implementation will connect to DB in the next step
    return {
      id: crypto.randomUUID(),
      storeId,
      agentId,
      toolName: tool.name,
      inputData: input,
      summary: { ar: tool.summarise(input, 'ar'), en: tool.summarise(input, 'en') },
      risk: tool.risk,
      status: 'pending',
      requestedAt: new Date(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
      idempotencyKey: `approval:${crypto.randomUUID()}`
    };
  }

  async handleDecision(approvalId: string, decision: 'approved' | 'rejected', decidedBy: string, channel: string): Promise<void> {
    // Spec Section 6: Execute after approval: re-run the policy check, re-read the target, then call the tool
    // This will be wired to DB and Tool Registry
  }

  async expireStaleApprovals(): Promise<void> {
    // Background job logic
  }
}