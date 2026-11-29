/**
 * Server-side controlled streaming client.
 *
 * Ports the ax-translator / rag-document-assistant `nvidiaChatStreamControlled`
 * pattern, generalized for any OpenAI-compatible provider (NVIDIA NIM or
 * OpenCode Zen). Used by /api/chat-stream in the Edge runtime.
 *
 * Guarantees (ax-translator pattern):
 *   - Raw fetch + manual SSE reader (no SDK) for maximum control
 *   - Per-call timeout via AbortController (tuned per provider)
 *   - Per-call retry with exponential backoff on transient errors
 *   - 429 rate-limit aware: long sleep + extra backoff, respects Retry-After
 *   - Line-buffered SSE parsing tolerant of partial frames across reads
 *   - Reasoning-as-content fallback when only reasoning_content is returned
 *   - Structured log lines via onLog callback
 *   - Live token chunks via onChunk callback
 *   - Returns full content + reasoning + model + timing metadata
 *
 * All requests use stream:true and accept: text/event-stream.
 */
import { MODELS } from './models';
import type { ChatMessage, ModelId } from './types';

/**
 * Strip MiniMax-style inline chain-of-thought from model content.
 * minimax-m3 emits its reasoning INLINE in `content` wrapped in
 * <think>...</think> when reasoning is not disabled (verified live
 * 2026-11-29 — no separate reasoning_content channel). With
 * `reasoning: { enabled: false }` the gateway suppresses the block, but
 * we strip defensively so a stray block (param ignored by an upstream
 * path, model quirk) never reaches pipeline output. An unclosed <think>
 * (truncated mid-reasoning) yields "" — callers treat that as an empty
 * round / empty content.
 */
function stripThinkBlocks(text: string): string {
  if (!text.includes('<think>')) return text;
  return text
    .replace(/<think>[\s\S]*?<\/think>\s*/g, '')
    .replace(/<think>[\s\S]*$/, '')
    .trim();
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function partialTagLen(s: string, tag: string): number {
  const max = Math.min(tag.length - 1, s.length);
  for (let i = max; i > 0; i--) {
    if (s.endsWith(tag.slice(0, i))) return i;
  }
  return 0;
}

/**
 * Stateful stream filter that removes minimax-m3's inline chain-of-thought
 * (<think>...</think>) from the token stream AS IT ARRIVES, so live chunks
 * never show reasoning text. Needed because minimax-m3's
 * reasoning:{enabled:false} toggle is NOT reliably honored by the gateway
 * (verified live 2026-11-29: 5/5 probe runs still emitted <think>). Handles
 * tags split across chunks by holding back a short suffix that could be a
 * partial tag, and swallows the whitespace between </think> and the answer
 * even when it arrives in separate chunks. If the stream ends inside an
 * unterminated <think>, everything held is reasoning and flush() drops it.
 */
class ThinkStreamFilter {
  private buf = '';
  private inThink = false;
  /** True right after a </think> close — swallow leading whitespace. */
  private swallowWs = false;

  constructor(private readonly emit: (text: string) => void) {}

  push(text: string): void {
    this.buf += text;
    let out = '';
    for (;;) {
      if (!this.inThink) {
        if (this.swallowWs) {
          // Model emits "</think>\n\nanswer" — drop the whitespace between
          // the close tag and the answer, even across chunk boundaries.
          this.buf = this.buf.replace(/^\s+/, '');
          if (!this.buf) break;
          this.swallowWs = false;
        }
        const open = this.buf.indexOf(THINK_OPEN);
        if (open === -1) {
          const hold = partialTagLen(this.buf, THINK_OPEN);
          if (hold) {
            out += this.buf.slice(0, this.buf.length - hold);
            this.buf = this.buf.slice(this.buf.length - hold);
          } else {
            out += this.buf;
            this.buf = '';
          }
          break;
        }
        out += this.buf.slice(0, open);
        this.buf = this.buf.slice(open + THINK_OPEN.length);
        this.inThink = true;
      } else {
        const close = this.buf.indexOf(THINK_CLOSE);
        if (close === -1) {
          const hold = partialTagLen(this.buf, THINK_CLOSE);
          this.buf = hold ? this.buf.slice(this.buf.length - hold) : '';
          break;
        }
        this.buf = this.buf.slice(close + THINK_CLOSE.length);
        this.inThink = false;
        this.swallowWs = true;
      }
    }
    if (out) this.emit(out);
  }

  /** Call when the upstream stream ends. Returns final visible text ("" if all reasoning). */
  flush(): string {
    const rest = this.inThink || this.swallowWs ? '' : this.buf;
    this.buf = '';
    return rest;
  }
}

/**
 * Generate a UUID via Web Crypto. The /api/chat-stream route runs on the
 * Edge Runtime, which cannot import 'node:crypto'. `crypto.randomUUID()` is
 * available globally in Edge and Node 19+.
 */
const newSessionId = (): string => crypto.randomUUID();

export interface ControlledStreamOptions {
  modelId: ModelId;
  apiKey: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** Per-call timeout in ms. Default = provider timeoutMs from models.ts. */
  timeoutMs?: number;
  /** Max attempts including the first. Default 3. */
  maxAttempts?: number;
  /** Called for every log line. */
  onLog?: (line: string) => void;
  /** Called for every content chunk as it arrives. */
  onChunk?: (text: string, reasoning: boolean) => void;
  /** Optional parent signal to also abort on (e.g. user cancel). */
  signal?: AbortSignal;
}

export interface ControlledStreamResult {
  content: string;
  reasoning: string;
  model: string;
  elapsedMs: number;
  attempts: number;
  /** Number of continuation rounds that were triggered (0 if the model finished in one call). */
  continuations: number;
  /** True if the model exhausted all continuations and is STILL truncated. */
  truncated: boolean;
}

const LOG_TAG = 'stream';

function log(opts: ControlledStreamOptions, msg: string): void {
  const line = `[${LOG_TAG}] ${msg}`;
  // eslint-disable-next-line no-console
  console.log(line);
  opts.onLog?.(line);
}

/**
 * Decide whether an error is worth a retry.
 * Same set as rag-document-assistant's isRetryableError, plus 429.
 */
function isRetryable(status: number, msg: string, errName: string): boolean {
  if ([429, 500, 502, 503, 504].includes(status)) return true;
  if (errName === 'AbortError') return true;
  const m = msg.toLowerCase();
  return (
    m.includes('timeout') ||
    m.includes('rate limit') ||
    m.includes('too many requests') ||
    m.includes('econnreset') ||
    m.includes('socket') ||
    m.includes('network')
  );
}

/**
 * Choose a backoff sleep (ms) for retry attempt N (1-based).
 * - 429: prefer Retry-After header (seconds → ms); else 5s, 15s, 30s.
 * - Other retryable: 500ms, 1s, 2s, 4s (exponential).
 */
function backoffMsFor(attempt: number, status: number, retryAfterSec: number | null): number {
  if (status === 429) {
    if (retryAfterSec !== null) return Math.min(retryAfterSec * 1000, 30_000);
    const tiers = [5_000, 15_000, 30_000];
    return tiers[Math.min(attempt - 1, tiers.length - 1)] ?? 30_000;
  }
  // Exponential backoff with cap
  return Math.min(500 * 2 ** (attempt - 1), 8_000);
}

/**
 * Execute one streaming attempt and accumulate content + reasoning.
 * Throws on timeout or HTTP error.
 */
async function streamOnce(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  onChunk?: (text: string, reasoning: boolean) => void,
): Promise<{
  content: string;
  reasoning: string;
  ttfbMs: number | null;
  sawDone: boolean;
  /**
   * finish_reason from the model:
   *   'stop'       — model finished naturally (clean stop)
   *   'length'     — model hit max_tokens mid-generation (output truncated)
   *   'content_filter' / 'tool_calls' / undefined — other terminal states
   *
   * We use 'length' to trigger an auto-continue call so the user sees the
   * full output instead of a truncated response.
   */
  finishReason: string | null;
}> {
  const callStart = Date.now();
  // OpenCode Zen requires x-opencode-session for routing — see
  // https://opencode.ai/docs/go/#where-can-i-use-it (enforcement tightened
  // 2026-09-06). NVIDIA NIM does not require this header.
  const isOpenCode = url.includes('opencode.ai');
  const upstreamHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    Accept: 'text/event-stream',
  };
  if (isOpenCode) {
    upstreamHeaders['x-opencode-session'] = newSessionId();
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: upstreamHeaders,
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });

  if (!response.ok) {
    const errText = await response.text();
    const err = new Error(`Upstream ${response.status}: ${errText.slice(0, 300)}`) as Error & {
      status?: number;
      retryAfter?: number | null;
    };
    err.status = response.status;
    const ra = response.headers.get('Retry-After');
    if (ra) {
      const parsed = Number.parseInt(ra, 10);
      err.retryAfter = Number.isFinite(parsed) ? parsed : null;
    }
    throw err;
  }
  if (!response.body) {
    throw new Error('Upstream returned no response body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let ttfbMs: number | null = null;
  let sawDone = false;
  let finishReason: string | null = null;

  // Filter minimax-m3's inline <think> chain-of-thought out of the LIVE
  // chunk stream — its reasoning:{enabled:false} toggle is NOT reliably
  // honored by the gateway (5/5 follow-up probe runs still emitted
  // <think>), so without this the raw reasoning would stream into the UI
  // and pollute the accumulated content on every call.
  const thinkFilter = new ThinkStreamFilter((clean) => {
    content += clean;
    onChunk?.(clean, false);
  });

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (ttfbMs === null) ttfbMs = Date.now() - callStart;

    buffer += decoder.decode(value, { stream: true });
    let nlIdx: number;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line || !line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        sawDone = true;
        // Flush the think filter first (returns any held-back visible text).
        const tail = thinkFilter.flush();
        if (tail) {
          content += tail;
          onChunk?.(tail, false);
        }
        // Reasoning-as-content fallback: if the model returned only
        // reasoning_content (no content), surface it as content instead
        // of returning empty.
        if (!content && reasoning) {
          content = reasoning;
          onChunk?.(reasoning, false);
        }
        return { content, reasoning, ttfbMs, sawDone, finishReason };
      }
      try {
        const json = JSON.parse(data);
        const choice = json.choices?.[0];
        const delta = choice?.delta;
        if (delta) {
          if (typeof delta.content === 'string' && delta.content) {
            // Route through the think filter — clean text is accumulated
            // and emitted by its callback.
            thinkFilter.push(delta.content);
          }
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            reasoning += delta.reasoning_content;
            onChunk?.(delta.reasoning_content, true);
          }
        }
        // Capture finish_reason as soon as it appears. The SSE stream emits
        // it on the final chunk BEFORE [DONE]. We need it to decide whether
        // to auto-continue (see chatCompletionControlled below).
        if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
          finishReason = choice.finish_reason;
        }
      } catch {
        // Partial JSON across chunks — wait for more bytes.
      }
    }
  }
  // Stream ended without an explicit [DONE]. Flush the think filter, then
  // apply the same reasoning fallback in case the model finished on a
  // reasoning-only flush.
  const tail = thinkFilter.flush();
  if (tail) {
    content += tail;
    onChunk?.(tail, false);
  }
  if (!content && reasoning) {
    content = reasoning;
    onChunk?.(reasoning, false);
  }
  return { content, reasoning, ttfbMs, sawDone, finishReason };
}

// Generic continuation prompt used when the model returns finish_reason:'length'.
// This does NOT modify the caller's system/user prompts — it's a fixed
// instruction appended only when a continuation round is needed. Works for
// both free-form text AND JSON output: the model sees its partial output
// in the assistant message and continues from exactly where it left off.
const CONTINUE_USER_PROMPT =
  'Continue your previous response from exactly where you left off. Do not repeat any text you have already produced. Do not add any preamble, acknowledgements, or summary — output only the continuation.';

// Max auto-continue rounds when the model returns finish_reason === 'length'.
// Each round re-calls the model with the partial output appended as an
// assistant message, asking it to continue. 3 rounds gives up to 4 total
// calls × max_tokens each of effective output capacity.
const DEFAULT_MAX_CONTINUATIONS = 3;

/**
 * Controlled, logged, time-bounded streaming chat completion with retry
 * + auto-continue on truncation.
 *
 * Returns the full content + reasoning + timing metadata. Throws the final
 * error if all attempts fail.
 *
 * Continue-on-length behavior:
 *   - When the model returns `finish_reason: "length"`, it means the output
 *     was truncated at max_tokens mid-generation. Instead of returning a
 *     truncated response, we automatically send another call with the partial
 *     output appended as an assistant message + a generic "continue from
 *     where you left off" user prompt, then concatenate. The browser sees
 *     continuous streaming with no visible boundary between the original
 *     call and continuation(s). Capped at maxContinuations (default 3).
 *     This is especially important for JSON output (ad copy, validation
 *     results) where truncation produces partial, unparseable JSON.
 */
export async function chatCompletionControlled(
  opts: ControlledStreamOptions,
): Promise<ControlledStreamResult> {
  const config = MODELS[opts.modelId];
  const timeoutMs = opts.timeoutMs ?? config.timeoutMs;
  const maxAttempts = opts.maxAttempts ?? 3;
  const maxContinuations = DEFAULT_MAX_CONTINUATIONS;
  const callStart = Date.now();

  log(
    opts,
    `start  provider=${config.id} model=${config.model} max_tokens=${opts.maxTokens ?? config.defaultMaxTokens} temp=${opts.temperature ?? 0.3} timeout=${timeoutMs}ms attempts=${maxAttempts} max_continuations=${maxContinuations}`,
  );

  // Accumulate across the original call + any continuation rounds.
  let fullContent = '';
  let fullReasoning = '';
  let attemptsUsed = 0;
  let continuations = 0;
  let stillTruncated = false;
  let lastErr: Error & { status?: number; retryAfter?: number | null } | null = null;

  // The messages array may grow across continuation rounds: each round
  // appends the assistant's partial output + the generic continue prompt.
  let roundMessages = opts.messages;

  // Loop: original call (round 0) + up to maxContinuations continuation rounds.
  for (let round = 0; round <= maxContinuations; round++) {
    let roundResult: { content: string; reasoning: string; ttfbMs: number | null; sawDone: boolean; finishReason: string | null } | null = null;

    // ─── Per-round retry loop (handles transient errors) ───────────
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);

      // Also abort if parent signal fires (e.g. user cancel)
      let onParentAbort: (() => void) | null = null;
      if (opts.signal) {
        if (opts.signal.aborted) controller.abort(opts.signal.reason);
        else {
          onParentAbort = () => controller.abort(opts.signal!.reason);
          opts.signal.addEventListener('abort', onParentAbort, { once: true });
        }
      }

      try {
        const result = await streamOnce(
          config.baseUrl,
          opts.apiKey,
          {
            model: config.model,
            messages: roundMessages,
            max_tokens: opts.maxTokens ?? config.defaultMaxTokens,
            temperature: opts.temperature ?? 0.3,
            // reasoningEffort 'none' = reasoning-disabled toggle models
            // (minimax-m3): send the reasoning object — the gateway ignores
            // reasoning_effort for it. GLM 5.3 ('low') keeps the flat param.
            ...(config.reasoningEffort === 'none'
              ? { reasoning: { enabled: false } }
              : config.reasoningEffort
                ? { reasoning_effort: config.reasoningEffort }
                : {}),
          },
          controller.signal,
          opts.onChunk,
        );
        clearTimeout(timeout);

        attemptsUsed++;
        roundResult = result;

        const elapsed = Date.now() - callStart;
        log(
          opts,
          `round=${round} ttfb=${result.ttfbMs ?? 'n/a'}ms  done attempt=${attempt} elapsed=${elapsed}ms content_chars=${result.content.length} (total=${fullContent.length + result.content.length}) reasoning_chars=${result.reasoning.length} finish_reason=${result.finishReason ?? 'n/a'}`,
        );
        break; // success — exit retry loop, move to continuation check
      } catch (err) {
        clearTimeout(timeout);
        const e = (err ?? new Error('unknown error')) as Error & { status?: number; retryAfter?: number | null };
        const elapsed = Date.now() - callStart;
        lastErr = e;
        const status = e.status ?? 0;
        if (e.name === 'AbortError') {
          log(opts, `TIMEOUT round=${round} attempt=${attempt} after ${timeoutMs}ms (or parent cancel)`);
        } else {
          log(
            opts,
            `ERROR round=${round} attempt=${attempt} after ${elapsed}ms status=${status || 'n/a'}: ${e.name}: ${e.message.slice(0, 200)}`,
          );
        }

        if (attempt >= maxAttempts) break;
        if (!isRetryable(status, e.message, e.name)) break;

        const base = backoffMsFor(attempt, status, e.retryAfter ?? null);
        const backoff = Math.round(base * (config.retryBackoffMultiplier ?? 1));
        log(opts, `retry  backing off ${backoff}ms before attempt ${attempt + 1} (status=${status || 'timeout'})`);
        await new Promise((r) => setTimeout(r, backoff));
      } finally {
        if (onParentAbort && opts.signal) {
          opts.signal.removeEventListener('abort', onParentAbort);
        }
      }
    }

    if (!roundResult) {
      // Round failed — if this is round 0, throw the error (no content at all).
      // If we already have partial content from earlier rounds, return it
      // with truncated=true so the caller knows the output is incomplete.
      if (round === 0) {
        const elapsed = Date.now() - callStart;
        const finalErr = lastErr ?? new Error('unknown error');
        throw new Error(
          `Upstream ${config.name} failed after ${maxAttempts} attempts (${elapsed}ms): ${finalErr.name}: ${finalErr.message}`,
        );
      }
      stillTruncated = true;
      log(opts, `TRUNCATED at round ${round} — upstream error after ${continuations} continuation(s)`);
      break;
    }

    // Reasoning-as-content fallback: if the model returned only
    // reasoning_content (no content), surface it as content.
    // Strip inline <think> blocks first: minimax-m3 emits its
    // chain-of-thought INSIDE content when reasoning is not disabled
    // (verified live 2026-11-29) — the visible content is what we keep
    // and resume from in continuation rounds.
    let roundContent = stripThinkBlocks(roundResult.content);
    const roundReasoning = roundResult.reasoning;
    if (!roundContent && roundReasoning) {
      log(opts, `round=${round} empty content — using ${roundReasoning.length} chars of reasoning as content`);
      roundContent = roundReasoning;
      opts.onChunk?.(roundReasoning, false);
    }

    // Accumulate across rounds.
    fullContent += roundContent;
    fullReasoning += roundReasoning;

    if (roundResult.finishReason !== 'length') {
      // Model finished naturally — no continuation needed.
      stillTruncated = false;
      break;
    }

    // finish_reason === 'length' → output was truncated.
    // If we have continuation budget left, append the partial output as
    // an assistant message + the generic continue prompt, and loop again.
    if (round >= maxContinuations || !roundContent) {
      stillTruncated = true;
      log(opts, `TRUNCATED after ${round + 1} round(s) — exhausted maxContinuations=${maxContinuations}. Output ends mid-structure.`);
      break;
    }

    continuations++;
    log(opts, `continue  round=${round + 1}/${maxContinuations} — model hit max_tokens, resuming from char ${fullContent.length}`);

    // Build the next round's messages: original + assistant's partial + continue prompt.
    roundMessages = [
      ...opts.messages,
      { role: 'assistant' as const, content: roundContent },
      { role: 'user' as const, content: CONTINUE_USER_PROMPT },
    ];
  }

  if (!fullContent) {
    const elapsed = Date.now() - callStart;
    const finalErr = lastErr ?? new Error('unknown error');
    throw new Error(
      `Upstream ${config.name} produced no content after ${attemptsUsed} attempt(s) (${elapsed}ms): ${finalErr.name}: ${finalErr.message}`,
    );
  }

  const elapsed = Date.now() - callStart;
  log(
    opts,
    `done   elapsed=${elapsed}ms content_chars=${fullContent.length} reasoning_chars=${fullReasoning.length} attempts=${attemptsUsed} continuations=${continuations} truncated=${stillTruncated}`,
  );

  return {
    content: fullContent,
    reasoning: fullReasoning,
    model: config.model,
    elapsedMs: elapsed,
    attempts: attemptsUsed,
    continuations,
    truncated: stillTruncated,
  };
}
