import type { ModelConfig, ModelId } from './types';

export const MODELS: Record<ModelId, ModelConfig> = {
  hy4: {
    id: 'hy4',
    name: 'Tencent Hy4',
    description: 'Tencent Hunyuan Hy4 flagship (model id "hy4") via the OpenCode Go gateway (opencode.ai/zen/go/v1). 1M-token context, up to 64K output tokens per call. reasoning_effort "none" (the gateway spec allows only "none" | "high") keeps TTFB low with no chain-of-thought billed.',
    baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions',
    model: 'hy4',
    reasoningEffort: 'none',
    docsUrl: 'https://opencode.ai/docs/go',
    timeoutMs: 120_000,
    // hy4 accepts up to 64K output tokens per call (gateway spec), so 8192
    // is a comfort budget for ad copy + validation JSON rather than a
    // truncation guard. The auto-continue loop covers longer outputs.
    defaultMaxTokens: 8192,
    // Flagship tier can be slower under burst traffic → keep the long
    // per-call timeout and full inter-stage cooldowns. The 3-attempt retry
    // loop handles transient failures on top.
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

export const DEFAULT_MODEL: ModelId = 'hy4';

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
