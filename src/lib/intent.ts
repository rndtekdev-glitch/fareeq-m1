import Groq from 'groq-sdk';

export type IntentResult = 
  | { intent: 'sales_today'; confidence: number }
  | { intent: 'pending_orders'; confidence: number }
  | { intent: 'talk_to_human'; confidence: number }
  | { intent: 'unknown'; confidence: number };

export async function parseIntent(text: string): Promise<IntentResult> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return { intent: 'unknown', confidence: 0 };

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
      model: 'openai/gpt-oss-20b', // Groq's current recommended fast model
      temperature: 0,
      response_format: { type: 'json_object' }
    });

    const responseText = completion.choices[0]?.message?.content || '{}';
    const parsed = JSON.parse(responseText);
    
    return {
      intent: parsed.intent || 'unknown',
      confidence: parsed.confidence || 0
    };
  } catch (err) {
    console.error('Intent parsing failed:', err);
    return { intent: 'unknown', confidence: 0 };
  }
}