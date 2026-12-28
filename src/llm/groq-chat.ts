import type { Repo } from '../db/types.js';
import { HttpError, requestJson, type HttpOptions } from '../lib/http.js';
import type { Logger } from '../logger.js';

/** One message in a Groq chat completions request. */
export interface GroqChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Response shape from Groq chat completions (OpenAI-compatible). */
interface GroqChatResponse {
  choices: Array<{ message: { role: string; content: string }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

/** Result of one chat call. */
export interface GroqChatResult {
  text: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
}

/** Deps for {@link GroqChat}. */
export interface GroqChatDeps {
  repo: Repo;
  log: Logger;
  apiBase: string;
  apiKey: string;
  fastModel: string;
  model: string;
  dailyTokenBudget: number;
  http?: HttpOptions;
  now?: () => Date;
}

/** Thrown when the per-store daily token budget is exhausted before a call. */
export class VoiceBudgetExhaustedError extends Error {
  constructor(public readonly storeId: number, public readonly used: number, public readonly budget: number) {
    super('voice daily token budget exhausted');
    this.name = 'VoiceBudgetExhaustedError';
  }
}

/** UTC YYYY-MM-DD, used as the day key for `voice_llm_usage`. */
export function dayKey(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Thin client for Groq's OpenAI-compatible chat completions endpoint with
 * a per-store daily token budget. Uses the fast model first and escalates
 * to the larger model when the fast reply is empty or very short.
 */
export class GroqChat {
  constructor(private readonly d: GroqChatDeps) {}

  /** Number of characters below which we consider a reply "very short" and escalate. */
  private static readonly ESCALATE_IF_SHORTER_THAN = 20;

  /** Returns tokens used today, for tests / instrumentation. */
  async tokensUsedToday(storeId: number): Promise<number> {
    const now = (this.d.now ?? (() => new Date()))();
    return this.d.repo.getVoiceTokensUsed(storeId, dayKey(now));
  }

  /**
   * Runs a chat completion with escalation and budget tracking.
   * Throws {@link VoiceBudgetExhaustedError} when the daily budget is already exhausted.
   */
  async chatWithEscalation(storeId: number, messages: GroqChatMessage[]): Promise<GroqChatResult> {
    const now = (this.d.now ?? (() => new Date()))();
    const used = await this.d.repo.getVoiceTokensUsed(storeId, dayKey(now));
    if (used >= this.d.dailyTokenBudget) {
      throw new VoiceBudgetExhaustedError(storeId, used, this.d.dailyTokenBudget);
    }
    const fast = await this.callModel(storeId, this.d.fastModel, messages, now);
    const reply = fast.text.trim();
    if (reply.length >= GroqChat.ESCALATE_IF_SHORTER_THAN) return fast;
    this.d.log.info(
      { storeId, from: this.d.fastModel, to: this.d.model, length: reply.length },
      'fast voice reply too short; escalating to the larger model',
    );
    // Only escalate if the budget still allows it.
    const usedAfterFast = used + fast.tokensIn + fast.tokensOut;
    if (usedAfterFast >= this.d.dailyTokenBudget) return fast;
    const big = await this.callModel(storeId, this.d.model, messages, now);
    return big.text.trim().length > reply.length ? big : fast;
  }

  private async callModel(
    storeId: number,
    model: string,
    messages: GroqChatMessage[],
    now: Date,
  ): Promise<GroqChatResult> {
    const body = JSON.stringify({
      model,
      messages,
      max_tokens: 400,
      temperature: 0.3,
    });
    let response: GroqChatResponse;
    try {
      response = await requestJson<GroqChatResponse>(
        `${this.d.apiBase}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.d.apiKey}`,
          },
          body,
        },
        this.d.http,
      );
    } catch (err: unknown) {
      this.d.log.warn(
        {
          storeId,
          model,
          errorName: err instanceof Error ? err.name : 'UnknownError',
          status: err instanceof HttpError ? err.status : undefined,
        },
        'groq chat call failed',
      );
      throw err;
    }
    const text = response.choices[0]?.message?.content ?? '';
    const tokensIn = Number(response.usage?.prompt_tokens ?? 0);
    const tokensOut = Number(response.usage?.completion_tokens ?? 0);
    await this.d.repo.addVoiceTokensUsed(storeId, dayKey(now), tokensIn, tokensOut);
    return { text, model, tokensIn, tokensOut };
  }
}
