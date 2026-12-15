# Google Ads AI Subagent

A **Next.js + TypeScript** app that turns a one-line product description into
Google Ads copy that actually passes compliance. Four specialized activities
run in sequence: **strategy → copy → validate → refine**, and any issues
the compliance activity flags are applied as fixes before you see the
result. Backed by a same-origin Vercel serverless proxy at `/api/chat`
so the browser never talks directly to the OpenCode gateway.

## Models

Pick one in the config bar:

| Model | Provider | Reasoning | Timeout |
| --- | --- | --- | --- |
| `minimax-m3` | MiniMax M3 via OpenCode Go (`opencode.ai/zen/go/v1`) | `none` | 120s |
| `glm-5.3` | OpenCode Zen (`opencode.ai/zen/go`) | `low` | 25s |

Reasoning-effort values are per-model: minimax-m3 accepts `none | low | high`
(verified live — we send `none` — fastest TTFB); when streaming, the model
still emits its reasoning INLINE via `delta.content` inside `<think>…</think>`
tags, which `lib/controlledStream.ts` strips before the JSON parser or the UI
sees it. GLM 5.3 rejects `none`, so it sends `low`. Both are set per-model in
`lib/models.ts`.

Your API key is stored only in `localStorage`; the app makes calls
straight to the provider via the same-origin Vercel serverless function —
no proxy the user has to trust, no logs.

## Stack

- **Next.js 14** (App Router) + **TypeScript 5**
- **React 18** with client components for the interactive parts
- Pure CSS, no UI framework
- Lint: `next lint` (uses `next/core-web-vitals` + `next/typescript`)
- Deploy: Vercel native (Next.js auto-detected)

## Scripts

```bash
npm install
npm run dev        # next dev
npm run build      # next build
npm run start      # next start (production)
npm run lint       # next lint
```

## Deploy to Vercel

1. Push to GitHub.
2. Import the repo in Vercel — Next.js is auto-detected.
3. No environment variables required. The user provides their own API
   key in the UI; the key is sent in the request `Authorization`
   header to `/api/chat` and forwarded to the upstream provider.
4. `app/api/chat/route.ts` is configured with `maxDuration: 120s` in
   `vercel.json` to handle the slowest provider responses.

## Architecture

```
app/
  layout.tsx              - root layout (server component)
  page.tsx                - home page (client component, all state)
  globals.css             - styles
  api/chat/route.ts       - Vercel serverless proxy (POST handler)
components/
  ConfigBar.tsx           - model + API key input
  PhaseTracker.tsx        - live status of each stage
  AdResult.tsx            - Google-style preview + copy button
lib/
  types.ts                - shared types
  models.ts               - model registry + stage temperatures
  jsonParser.ts           - robust LLM JSON parser
  llmClient.ts            - browser-side fetch wrapper
  pipeline.ts             - AX DSPy-style state machine
```

The browser never calls the OpenCode gateway directly — the endpoint
don't return CORS headers. Instead, it calls `POST /api/chat` (same
origin), and the serverless function in `app/api/chat/route.ts`
forwards the request with the user's bearer token to the upstream
provider.

## Why these patterns?

Ported from
[ax-opencode-translator](https://github.com/zazikant/ax-opencode-translator)
and
[ax-translator](https://github.com/zazikant/ax-translator):

- **AX DSPy-style orchestration** — `ErrorEntry` history, `compileRefinePrompt()`
  (DSPy `Module.compile()` analog), `isEcho()` detection, `resumeFrom`
  state machine. Activities (intent → copy → validate → refine) carry
  results forward, never recompute earlier stages.
- **Stage-specific temperatures** — intent/copy at 0.3 (focused),
  validate at 0.1 (objective), refine at 0.2 (creative fixes).
- **Dynamic `max_tokens` per stage** — calculated from input length
  (1 token ≈ 4 chars Latin / 2 chars CJK), clamped per-stage.
- **Robust JSON parser** — strips code fences, extracts balanced
  brackets, fixes trailing commas, falls back to greedy regex.
- **Per-model reasoning effort** — minimax-m3 accepts `none | low | high`
  (verified live — we send `none` for fast calls); GLM 5.3 rejects `none`,
  so it sends `low` to minimize the budget spent on character-counting CoT.
- **User-friendly errors** — 401/403/404/429/5xx each map to a specific
  message instead of dumping the raw body.
- **Per-model timeout** — MiniMax M3: 120s (matches `ax-translator`'s transport);
  GLM 5.3: 25s.
- **AbortController plumbing** — user can cancel mid-run, and every fetch
  has a model-specific timeout.
- **Fast mode** — single-pass `intent → copy` for Vercel Hobby plan or
  when speed matters more than validation.

## AX DSPy Pipeline — Provenance

Ported **word-to-word** from the "Bible" repo
[`atomic-graph-opencode`](https://github.com/zazikant/atomic-graph-opencode)
(`src/lib/axPipeline.ts` + `src/lib/opencodeClient.ts`) — same port
methodology already applied to `ax-opencode-translator`, `ax-translator`,
`gsap-animation-pipeline`, `tradingview-notes-app`, and `Dspy-app`.
Only the activity changes (knowledge-graph extraction → Google Ads copy);
the DSPy scaffolding is identical.

```
intent → copy → validate ──(score ≥ 0.75)──► done
                  ▲                │
                  └── refine ◄─────┘   (compiled DSPy fix context, ≤ maxRefinements)
```

| Bible pattern | Where here |
|---|---|
| `isEcho()` — `<10`-char guard, prefix-200 overlap, 0.5 length ratio | `lib/pipeline.ts` (verbatim) |
| `compileRefinePrompt()` — issues + error history → surgical context | `lib/pipeline.ts` (verbatim) |
| `callWithRetryAwareness()` — rate-limit/transient detection + friendly messages, records `ErrorEntry` history | `lib/pipeline.ts` (verbatim, free function) |
| `recoverTruncatedJSON()` — closeOpenBrackets → truncateToLastCompleteElement → recoverFieldsIndividually | `lib/jsonParser.ts` (verbatim, fields adapted to ad copy) |
| `chatJSON` parse-then-recover chain | `parseLLMJsonWithRecovery()` in `lib/jsonParser.ts` |
| Stage temperatures (0.3 generation / 0.1 validate / 0.2 refine) | `lib/models.ts` (unchanged — already matched) |
| `calculateMaxTokens` — validate fixed 1024, floor 2048, cap 8192 | `lib/pipeline.ts` (verbatim) |
| `run()` state machine — `while (attempt < max && score < threshold)`, `VALIDATION_THRESHOLD = 0.75`, results carried forward | `runFullPipeline()` (Bible shape; score 0-1 internally, `PipelineOutput.score` stays 0-1) |
| `runFast()` — estimated 0.85, echo-retry on generation stages | `runFastPipeline()` |

**Documented deviation** (same as the other ports): the per-call transport
retry stays in `lib/controlledStream.ts` (3 attempts, 429-aware backoff,
provider-tuned for browser SSE responsiveness) instead of the Bible proxy
route's 15-second delay loop; `callWithRetryAwareness` provides the Bible's
error-awareness layer on top.

External contract unchanged: `runPipeline(input) → PipelineOutput`
(`ad`, `stages`, `pipeline`, `score`, `attempts`, `refinements`, `mode`),
`StageLog`, `AdResult`, both API routes, and the UI.
