import type { ModelConfig, ModelId } from './types';

export const MODELS: Record<ModelId, ModelConfig> = {
  'nvidia-nemotron-ultra': {
    id: 'nvidia-nemotron-ultra',
    name: 'NVIDIA Nemotron Ultra 550B',
    description: 'NVIDIA Nemotron-3-Ultra-550B (MoE, 55B active) served via NVIDIA NIM (integrate.api.nvidia.com). Reasoning model — always sends reasoning_effort low to keep TTFB ~4s.',
    baseUrl: 'https://integrate.api.nvidia.com/v1/chat/completions',
    model: 'nvidia/nemotron-3-ultra-550b-a55b',
    reasoningEffort: 'low',
    docsUrl: 'https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b',
    timeoutMs: 120_000,
    // Nemotron-3's known failure mode: with a small max_tokens it can spend
    // the entire budget on reasoning_content and return empty content.
    // 8192 (tradingview-notes-app-nvidia NVIDIA_DEFAULT_MAX_TOKENS) leaves
    // room for both the reasoning trail and the actual answer.
    defaultMaxTokens: 8192,
    // NVIDIA NIM can be slow for long generations (TTFB ~4s with reasoning
    // effort low) → keep the long per-call timeout and full inter-stage
    // cooldowns. The 3-attempt retry loop handles transient failures on top.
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

export const DEFAULT_MODEL: ModelId = 'nvidia-nemotron-ultra';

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
