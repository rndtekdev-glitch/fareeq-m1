import Groq from 'groq-sdk';
import { z } from 'zod';
import { createLogger, type Logger } from '../logger.js';

/** Supported conversational intents recognized from merchant or shopper voice queries. */
export type RecognizedIntent =
  | 'sales_today'
  | 'pending_orders'
  | 'talk_to_human'
  | 'unknown';

/** Structured intent classification result returned by {@link parseIntent}. */
export type IntentResult =
  | { intent: 'sales_today'; confidence: number }
  | { intent: 'pending_orders'; confidence: number }
  | { intent: 'talk_to_human'; confidence: number }
  | { intent: 'unknown'; confidence: number };

const intentResponseSchema = z.object({
  intent: z
    .enum(['sales_today', 'pending_orders', 'talk_to_human', 'unknown'])
    .catch('unknown'),
  confidence: z.number().min(0).max(1).catch(0),
});

/**
 * Classifies transcribed text into a supported Fareeq operational intent via Groq LLM.
 * Returns `{ intent: 'unknown', confidence: 0 }` safely when `GROQ_API_KEY` is missing
 * or if the upstream LLM request or JSON parsing fails.
 *
 * @param text - Transcribed utterance text to classify (never logged).
 * @param log - Optional Pino logger instance for safe diagnostic logging.
 * @returns Classified intent and confidence score in `[0, 1]`.
 */
export async function parseIntent(
  text: string,
  log: Logger = createLogger(),
): Promise<IntentResult> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return { intent: 'unknown', confidence: 0 };
  }

  const groq = new Groq({ apiKey });
  const prompt = `
    You are an AI assistant for a Salla store merchant.
    The merchant or customer said: "${text}"
    
    Classify their intent into exactly one of these categories:
    - "sales_today": If they are asking about sales, revenue, or money earned today.
    - "pending_orders": If they are asking about orders waiting, COD pending, or unconfirmed orders.
    - "talk_to_human": If they want to speak to a human, a team member, customer support, or say things like "I want to talk to someone", "help me", etc.
    - "unknown": If it doesn't match the above.
    
    Respond ONLY with a valid JSON object like this: {"intent": "talk_to_human", "confidence": 0.95}
  `;

  try {
    const completion = await groq.chat.completions.create({
      messages: [{ role: 'user', content: prompt }],
      model: 'openai/gpt-oss-20b',
      temperature: 0,
      response_format: { type: 'json_object' },
    });

    const responseText = completion.choices[0]?.message?.content ?? '{}';
    const parsedJson: unknown = JSON.parse(responseText);
    return intentResponseSchema.parse(parsedJson);
  } catch (err: unknown) {
    log.error(
      { errorName: err instanceof Error ? err.name : 'UnknownError' },
      'intent parsing failed',
    );
    return { intent: 'unknown', confidence: 0 };
  }
}
