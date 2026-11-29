import type { ModelConfig, ModelId } from './types';

export const MODELS: Record<ModelId, ModelConfig> = {
  'opencode-minimax-m3': {
    id: 'opencode-minimax-m3',
    name: 'OpenCode Go — MiniMax M3',
    description:
      'MiniMax M3 (minimax/MiniMax-M3) via opencode.ai/zen/go. Replaced NVIDIA gpt-oss-120b/20b (2026-11-29) and then Hy4 (2026-11-29) as the default. minimax-m3 is a reasoning model with a TOGGLE (catalog: reasoning {toggle:true}, no effort levels) — its chain-of-thought comes back INLINE in content wrapped in <think>...</think> when not disabled (no separate reasoning channel). reasoning:{enabled:false} turns the toggle off: verified against the live gateway (2/2 clean runs, 0.8-3s total, no think block); the streaming client also strips stray <think> blocks defensively.',
    baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions',
    model: 'minimax-m3',
    reasoningEffort: 'none',
    docsUrl: 'https://opencode.ai/docs/go',
    // minimax-m3 with reasoning disabled responds in ~1-3s — 50s per-call
    // timeout is comfortable. Full inter-stage cooldowns kept from the
    // NVIDIA setup.
    timeoutMs: 50_000,
    defaultMaxTokens: 2048,
    cooldownMultiplier: 1,
    retryBackoffMultiplier: 1,
  },
  'opencode-glm-5.3': {
    id: 'opencode-glm-5.3',
    name: 'OpenCode Zen — GLM 5.3',
    description: 'GLM 5.3 via opencode.ai/zen/go. Thinking-only model — uses reasoning_effort "low" to keep reasoning overhead minimal.',
    baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions',
    model: 'glm-5.3',
    reasoningEffort: 'low',
    docsUrl: 'https://opencode.ai/docs/zen',
    // OpenCode Zen is fast — don't sit on a stalled request for 50s.
    // 25s is plenty for any reasonable completion from this model.
    timeoutMs: 25_000,
    defaultMaxTokens: 4096,
    // Fast + reliable → skip inter-stage cooldowns entirely. Let one
    // stage flow straight into the next without artificial waits.
    cooldownMultiplier: 0,
    // Cut retry backoff to a token 200ms hop so we recover quickly.
    retryBackoffMultiplier: 0.2,
  },
};

export const DEFAULT_MODEL: ModelId = 'opencode-minimax-m3';

export const STAGE_TEMPERATURES = {
  intent: 0.3,
  copy: 0.3,
  compliance: 0.1,
  refine: 0.2,
} as const;

export const STAGE_MAX_TOKENS = {
  intent: 2048,
  copy: 2048,
  compliance: 1024,
  refine: 2048,
} as const;
