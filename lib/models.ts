import type { ModelConfig, ModelId } from './types';

export const MODELS: Record<ModelId, ModelConfig> = {
  'opencode-hy4': {
    id: 'opencode-hy4',
    name: 'OpenCode Go — Hy4',
    description:
      'Hy4 (tencent/hy4) via opencode.ai/zen/go. Replaced NVIDIA gpt-oss-120b/20b as the default (2026-11-29). hy4 supports only reasoning_effort "none" | "high" — its default (high) exhausts max_tokens on the reasoning channel before any content is emitted, so we send "none": verified against the live gateway with a real prompt (2/2 clean runs, TTFB ~1.5s, full output in ~2.3s).',
    baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions',
    model: 'hy4',
    reasoningEffort: 'none',
    docsUrl: 'https://opencode.ai/docs/go',
    // hy4 with reasoning disabled responds in 2-15s — 50s per-call timeout
    // is comfortable. Full inter-stage cooldowns kept from the NVIDIA setup.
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

export const DEFAULT_MODEL: ModelId = 'opencode-hy4';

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
