/**
 * Vercel serverless proxy — `/api/chat`.
 *
 * The browser can't call the OpenCode Zen gateway directly because the
 * endpoint doesn't return CORS headers. This proxy accepts a chat completion
 * request from the same-origin Next.js frontend and forwards it server-side.
 *
 * The user's API key travels in the `Authorization: Bearer` header of this
 * request and is forwarded upstream as-is. Nothing is stored.
 *
 * Implements the EXACT request shape used by:
 *   - ax-translator/src/lib/minimax-m3-client.ts   (MiniMax M3, 120s timeout, reasoning_effort='none')
 *   - ax-opencode-translator/src/lib/llm-client.ts  (OpenCode, 50s, reasoning_effort="low")
 *
 * OpenCode gateway additionally requires `x-opencode-session` for routing
 * (enforcement tightened 2026-09-06) plus a custom User-Agent.
 * See https://opencode.ai/docs/go/#where-can-i-use-it
 */

import { randomUUID } from 'node:crypto';

interface ChatRequest {
  model: 'minimax-m3' | 'opencode-glm-5.3';
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
}

interface ProviderConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly defaultMaxTokens: number;
  readonly reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
}

const PROVIDERS: Record<ChatRequest['model'], ProviderConfig> = {
  'minimax-m3': {
    baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions',
    model: 'minimax-m3',
    defaultMaxTokens: 8192,
    // minimax-m3 accepts 'none' | 'low' | 'high' (verified live). 'none'
    // keeps TTFB fast. NOTE: when streaming, the model still emits its
    // reasoning INLINE via delta.content inside <think>...</think> tags —
    // lib/controlledStream.ts strips those blocks (this non-stream route's
    // responses are clean: the gateway suppresses think tags when
    // stream:false with 'high'... with 'none' the client's JSON parser
    // tolerates preamble; see lib/jsonParser.ts).
    reasoningEffort: 'none',
  },
  'opencode-glm-5.3': {
    baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions',
    model: 'glm-5.3',
    defaultMaxTokens: 4096,
    // OpenCode Zen: GLM 5.3 is thinking-only and rejects 'none'.
    // Use 'low' (must be string, not int).
    reasoningEffort: 'low',
  },
};

const ALLOWED_MODELS = new Set(Object.keys(PROVIDERS));

export async function POST(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const auth = req.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) {
    return new Response(JSON.stringify({ error: 'Missing Authorization: Bearer header' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const apiKey = auth.slice('Bearer '.length).trim();
  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'Empty API key' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let body: ChatRequest;
  try {
    body = (await req.json()) as ChatRequest;
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!body.model || !ALLOWED_MODELS.has(body.model)) {
    return new Response(JSON.stringify({ error: `Unknown model: ${body.model}` }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return new Response(JSON.stringify({ error: 'messages must be a non-empty array' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const config = PROVIDERS[body.model];
  const upstreamBody: Record<string, unknown> = {
    model: config.model,
    messages: body.messages,
    max_tokens: body.maxTokens ?? config.defaultMaxTokens,
    temperature: body.temperature ?? 0.3,
    stream: false,
  };
  if (config.reasoningEffort) {
    upstreamBody.reasoning_effort = config.reasoningEffort;
  }

  // Build upstream headers. OpenCode Zen requires x-opencode-session for
  // routing (HTTP 400 MissingSessionID otherwise) plus a custom User-Agent.
  const isOpenCode = config.baseUrl.includes('opencode.ai');
  const upstreamHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  if (isOpenCode) {
    upstreamHeaders['x-opencode-session'] = randomUUID();
    upstreamHeaders['User-Agent'] = 'google-ads-subagent/1.0 (opencode-go)';
  }

  try {
    const upstream = await fetch(config.baseUrl, {
      method: 'POST',
      headers: upstreamHeaders,
      body: JSON.stringify(upstreamBody),
    });

    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { 'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json' },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ error: `Upstream call failed: ${msg}` }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
