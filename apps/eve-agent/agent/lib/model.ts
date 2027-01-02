import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { defineDynamic } from 'eve';
import { Agent, fetch as undiciFetch } from 'undici';
import { modelState, processHint } from './model-state.ts';
import {
  DEFAULT_LOCAL_MODEL,
  createSyntheticChatResponse,
  resolveRuntimeConfig,
  type EveCloudProvider,
  type EveMode,
  type EveRuntimeConfig,
} from './offline-fallback.mjs';

/**
 * Model selection for Eve and her subagents.
 *
 * Three runtime modes (resolved from env via `resolveRuntimeConfig`):
 * - `cloud`: optional free-tier OpenAI-compatible cloud LLM key slot (`EVE_API_KEY`, `OPENROUTER_API_KEY`,
 *   `GROQ_API_KEY`, or `GEMINI_API_KEY`, paired with optional `EVE_MODEL_URL` / `EVE_MODEL`). Sends
 *   `Authorization: Bearer <key>` on every request.
 * - `offline-fallback`: explicit `EVE_OFFLINE_FALLBACK=true` with no cloud key; answers immediately with a
 *   friendly language-matched status message instead of failing or hanging.
 * - `local` (default): local Pack of Pups (`pack-of-pups-exact`) through Model Guard (`127.0.0.1:18090/v1`,
 *   32,768 context, `--jinja` JSON tool calls, `--reasoning on`, `-np 1` sequential queuing). When Model Guard
 *   is unreachable (e.g. `ECONNREFUSED`), falls back gracefully to the friendly offline message unless
 *   `EVE_OFFLINE_FALLBACK=false` is explicitly set.
 *
 * Legacy `bionic/<id>` or `local/<id>` prefixes are stripped in local mode so old env overrides keep working.
 * `ollama/…` entries are ignored with a warning in local mode.
 *
 * Overrides: EVE_API_KEY / OPENROUTER_API_KEY / GROQ_API_KEY / GEMINI_API_KEY, EVE_OFFLINE_FALLBACK,
 * EVE_MODEL (primary), EVE_FALLBACK_MODELS (comma list), EVE_MODEL_URL (legacy alias: EVE_BIONIC_URL),
 * EVE_CONTEXT_TOKENS (cap), EVE_MODEL_RECOVER_MINUTES, EVE_MODEL_TIMEOUT_MS.
 */

const RUNTIME: EveRuntimeConfig = resolveRuntimeConfig(process.env);

export const EVE_MODE: EveMode = RUNTIME.mode;
export const EVE_CLOUD_PROVIDER: EveCloudProvider = RUNTIME.provider;
export const EVE_API_KEY: string | undefined = RUNTIME.apiKey;
export const MODEL_URL: string = RUNTIME.modelUrl;

/**
 * Context windows (tokens) Eve assumes per model; compaction starts at 80 % of it. Pack of Pups runs with `-c 32768`,
 * so Eve compacts at ~26k tokens (the first prompt is about 9,300 tokens).
 */
const CONTEXT_WINDOW: Record<string, number> = {
  'pack-of-pups-exact': 32_768,
  'qwen4-35b-a3b-gsq-rco': 32_768,
};

/**
 * Model Guard runs Pack of Pups with `-np 1` (sequential queuing, 600 s proxy timeout), so a step can wait for its
 * first byte while another request finishes. Node's fetch would give up after 5 minutes without headers; this waits
 * EVE_MODEL_TIMEOUT_MS (default 5 minutes) for headers and between streamed chunks. A refused connection fails within
 * 5 seconds.
 */
const MODEL_TIMEOUT_MS = Math.max(60_000, Number(process.env.EVE_MODEL_TIMEOUT_MS) || 5 * 60_000);
const dispatcher = new Agent({ headersTimeout: MODEL_TIMEOUT_MS, bodyTimeout: MODEL_TIMEOUT_MS, connectTimeout: 5_000 });

/** Start of every "local model cannot answer" error, so the drawer and the logs show one plain sentence. */
export const MODEL_UNAVAILABLE = 'The local model is unavailable';

/** How long a successful probe of `GET /models` is trusted before the next model call probes again. */
const PROBE_TTL_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

function describeFailure(err: unknown, timeoutMs: number, modelUrl = MODEL_URL): string {
  const e = err as { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = e?.cause?.code || e?.code || '';
  if (e?.name === 'TimeoutError' || /TIMEOUT/.test(code)) return `no answer from ${modelUrl} within ${Math.round(timeoutMs / 1000)} s`;
  if (code === 'ECONNREFUSED') return `nothing is listening at ${modelUrl}`;
  return `${code || e?.name || 'error'} at ${modelUrl}: ${(e?.cause?.message || e?.message || String(err)).slice(0, 160)}`;
}

const unavailable = (why: string) =>
  new Error(`${MODEL_UNAVAILABLE} (Model Guard: ${why}). Eve runs only on this Mac's local model; try again once Model Guard answers.`);

/** Local engine's answer when the context window is full or the slot is busy/loading. Worth one retry. */
const CONTEXT_FULL_RE = /context (size|length|window)[^.]*exceed|exceed[^.]*context|context size has been exceeded|exceeds the available context/i;
const BUSY_RE = /busy|overloaded|no (free|available) slot|too many requests|model is (still )?loading|loading model/i;
/** Local engine itself failed. */
const ENGINE_ERROR_RE = /compute error|engine protocol|channel error|server_error|not loaded|failed to load/i;
const RETRY_DELAY_MS = 3_000;

const isAbort = (err: unknown, init?: RequestInit) =>
  Boolean(init?.signal?.aborted) || (err as { name?: string })?.name === 'AbortError';

/** Pack of Pups (exact) request defaults: bounded low reasoning, 4K token cap, lower temp for reliable tool calls. */
const PACK_OF_PUPS_RE = /pack-of-pups/i;
const VALID_PUPS_EFFORTS = new Set(['xhigh', 'high', 'low', 'off']);

/**
 * Applies model-specific request tuning to `/chat/completions` JSON bodies before sending to Model Guard.
 *
 * Pack of Pups defaults to unbounded high reasoning at temp 1.0, which can spend >360 s in a reasoning loop or
 * exhaust output budget before emitting a tool call. Setting `reasoning_effort: "low"`, `max_tokens: 4096`, and
 * `temperature: 0.4` (all env-overridable) keeps thinking enabled while cutting latency and variance.
 * Non-Pack-of-Pups models are left untouched so overrides like Qwen4 or cloud models never receive unsupported fields.
 */
export function tuneLocalModelRequest(rawBody: string): string {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return rawBody;
  }
  const model = typeof parsed.model === 'string' ? parsed.model : '';
  if (!PACK_OF_PUPS_RE.test(model)) return rawBody;

  let changed = false;
  if (parsed.reasoning_effort === undefined) {
    const envEffort = process.env.EVE_REASONING_EFFORT?.trim().toLowerCase();
    parsed.reasoning_effort = envEffort && VALID_PUPS_EFFORTS.has(envEffort) ? envEffort : 'low';
    changed = true;
  }
  if (parsed.max_tokens === undefined && parsed.max_completion_tokens === undefined) {
    const envMax = Number(process.env.EVE_MAX_TOKENS);
    parsed.max_tokens = Number.isFinite(envMax) && envMax >= 256 ? Math.trunc(envMax) : 4096;
    changed = true;
  }
  if (parsed.temperature === undefined) {
    const envTemp = process.env.EVE_TEMPERATURE?.trim();
    const t = envTemp !== undefined && envTemp !== '' ? Number(envTemp) : 0.4;
    if (Number.isFinite(t) && t >= 0 && t <= 2) {
      parsed.temperature = t;
      changed = true;
    }
  }
  return changed ? JSON.stringify(parsed) : rawBody;
}

/** True when a non-streaming chat completion returned neither text nor tool calls (e.g. reasoning-only cutoff). */
export function isEmptyCompletion(body: string): boolean {
  try {
    const json = JSON.parse(body) as {
      choices?: { message?: { content?: string | null; tool_calls?: unknown[] } }[];
    };
    const msg = json.choices?.[0]?.message;
    if (!msg) return false;
    const hasText = typeof msg.content === 'string' && msg.content.trim().length > 0;
    const hasTools = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    return !hasText && !hasTools;
  } catch {
    return false;
  }
}

export interface ModelFetchOptions {
  runtime?: EveRuntimeConfig;
  fetchImpl?: typeof undiciFetch;
  retryDelayMs?: number;
  probeTimeoutMs?: number;
}

function withBearerAuth(init: Parameters<typeof undiciFetch>[1], apiKey: string): Parameters<typeof undiciFetch>[1] {
  const headers = new Headers(init?.headers as HeadersInit | undefined);
  if (!headers.has('authorization')) {
    headers.set('authorization', `Bearer ${apiKey}`);
  }
  const plain: Record<string, string> = {};
  headers.forEach((value, key) => {
    plain[key] = value;
  });
  return { ...init, headers: plain };
}

/**
 * Creates the fetch function used for every model call:
 * - `offline-fallback`: immediately returns a synthetic OpenAI chat completion response in Spanish or English.
 * - `cloud`: attaches `Authorization: Bearer <key>`, skips local Model Guard probing, and retries once on 429/5xx.
 * - `local`: probes Model Guard first, tunes Pack of Pups requests, retries once on empty/busy/context-full/engine
 *   error, and falls back gracefully to the offline assistant message when Model Guard is unreachable.
 */
export function createModelFetch(opts: ModelFetchOptions = {}): typeof fetch {
  const runtime = opts.runtime ?? RUNTIME;
  const doFetch = opts.fetchImpl ?? undiciFetch;
  const retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;
  const probeTimeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  let probedOkAt = 0;

  async function probeModelServer(): Promise<string | null> {
    if (Date.now() - probedOkAt < PROBE_TTL_MS) return null;
    try {
      const r = await doFetch(`${runtime.modelUrl}/models`, { signal: AbortSignal.timeout(probeTimeoutMs) });
      await r.body?.cancel();
      if (!r.ok) return `HTTP ${r.status} from ${runtime.modelUrl}/models`;
      probedOkAt = Date.now();
      return null;
    } catch (err) {
      return describeFailure(err, probeTimeoutMs, runtime.modelUrl);
    }
  }

  async function modelFetch(
    input: Parameters<typeof undiciFetch>[0],
    init?: Parameters<typeof undiciFetch>[1],
  ): Promise<Response | Awaited<ReturnType<typeof undiciFetch>>> {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
    const isChatCompletion = /\/chat\/completions(?:\?|$)/.test(url);

    if (runtime.mode === 'offline-fallback') {
      return createSyntheticChatResponse(typeof init?.body === 'string' ? init.body : '');
    }

    if (runtime.mode === 'cloud') {
      const cloudInit = runtime.apiKey ? withBearerAuth(init, runtime.apiKey) : init;
      for (let attempt = 1; ; attempt++) {
        const res = await doFetch(input, { ...cloudInit, dispatcher });
        if (res.ok) return res;
        if (attempt === 1 && (res.status === 429 || res.status === 503 || res.status >= 500)) {
          console.warn(`[eve] cloud model server answered ${res.status}; retrying once in ${retryDelayMs / 1000} s`);
          await res.body?.cancel().catch(() => {});
          await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        return res;
      }
    }

    const down = await probeModelServer();
    if (down) {
      if (runtime.allowUnreachableFallback && isChatCompletion) {
        console.warn(`[eve] local model unreachable (${down}); returning graceful offline fallback message`);
        return createSyntheticChatResponse(typeof init?.body === 'string' ? init.body : '');
      }
      throw unavailable(down);
    }

    const tunedInit =
      init && typeof init.body === 'string' && isChatCompletion
        ? { ...init, body: tuneLocalModelRequest(init.body) }
        : init;

    for (let attempt = 1; ; attempt++) {
      let res: Awaited<ReturnType<typeof undiciFetch>>;
      try {
        res = await doFetch(input, { ...tunedInit, dispatcher });
      } catch (err) {
        if (isAbort(err, tunedInit as RequestInit)) throw err;
        probedOkAt = 0;
        const why = describeFailure(err, MODEL_TIMEOUT_MS, runtime.modelUrl);
        if (runtime.allowUnreachableFallback && isChatCompletion) {
          console.warn(`[eve] local model connection failed (${why}); returning graceful offline fallback message`);
          return createSyntheticChatResponse(typeof init?.body === 'string' ? init.body : '');
        }
        throw unavailable(why);
      }
      if (res.ok) {
        const ct = res.headers.get('content-type') ?? '';
        if (attempt === 1 && /application\/json/i.test(ct) && isChatCompletion) {
          const text = await res.clone().text().catch(() => '');
          if (isEmptyCompletion(text)) {
            console.warn(`[eve] local model returned an empty completion; retrying once in ${retryDelayMs / 1000} s`);
            await res.body?.cancel().catch(() => {});
            await new Promise((r) => setTimeout(r, retryDelayMs));
            continue;
          }
        }
        return res;
      }
      if (!(res.status === 400 || res.status === 429 || res.status >= 500)) return res;
      const body = await res.clone().text().catch(() => '');
      const full = CONTEXT_FULL_RE.test(body);
      const busy = !full && (res.status === 429 || res.status === 503 || BUSY_RE.test(body));
      const broken = !full && !busy && ENGINE_ERROR_RE.test(body);
      if (!full && !busy && !broken) return res;
      const kind = full ? 'context full' : busy ? 'busy' : 'engine error';
      if (attempt === 1) {
        console.warn(`[eve] local model server answered ${res.status} (${kind}); retrying once in ${retryDelayMs / 1000} s`);
        await res.body?.cancel().catch(() => {});
        await new Promise((r) => setTimeout(r, retryDelayMs));
        continue;
      }
      if (broken) {
        probedOkAt = 0;
        throw unavailable(`its engine failed: ${(/"message\\?":\\?"([^"\\]+)/.exec(body)?.[1] || body).slice(0, 120)}`);
      }
      throw new Error(
        full
          ? `${MODEL_UNAVAILABLE} right now: the local model's 32K context is full. Start a new chat if this one is long, or try again in a minute.`
          : `${MODEL_UNAVAILABLE} right now: the local model is busy with another request (HTTP ${res.status}). Try again in a minute.`,
      );
    }
  }

  return modelFetch as unknown as typeof fetch;
}

const localFetch = createModelFetch();

const list = (raw: string | undefined) =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** `ollama/…` entries from an old configuration are dropped in local mode: Ollama was retired on 2026-12-10. */
const localOnly = (entries: string[]) =>
  entries.filter((entry) => {
    if (!/^ollama\//i.test(entry)) return true;
    console.warn(`[eve] ignoring model ${entry}: Eve runs on Model Guard only (no Ollama since 2026-12-10)`);
    return false;
  });

export const EVE_MODEL =
  EVE_MODE === 'cloud'
    ? process.env.EVE_MODEL?.trim() || RUNTIME.defaultModel
    : localOnly([process.env.EVE_MODEL?.trim() || ''])[0] || DEFAULT_LOCAL_MODEL;

const fallbacks = EVE_MODE === 'cloud' ? list(process.env.EVE_FALLBACK_MODELS) : localOnly(list(process.env.EVE_FALLBACK_MODELS));

/** Primary first, then fallbacks, no duplicates. Never empty. */
export const MODEL_CHAIN: readonly string[] = [...new Set([EVE_MODEL, ...fallbacks])];

/** Upper bound for the context window Eve assumes (compaction starts at 80 % of it). */
export const EVE_CONTEXT_TOKENS = Math.max(16_000, Number(process.env.EVE_CONTEXT_TOKENS) || 32_768);

/** After this long on a fallback model, the session tries the primary again. */
export const EVE_MODEL_RECOVER_MS = Math.max(1, Number(process.env.EVE_MODEL_RECOVER_MINUTES) || 15) * 60_000;

export const contextWindowFor = (model: string): number => {
  const { modelId } = parseModel(model);
  return Math.min(CONTEXT_WINDOW[modelId] ?? CONTEXT_WINDOW[model] ?? EVE_CONTEXT_TOKENS, EVE_CONTEXT_TOKENS);
};

export const clampIndex = (i: number): number => (Number.isFinite(i) && i > 0 ? Math.min(Math.trunc(i), MODEL_CHAIN.length - 1) : 0);

/** `pack-of-pups-exact` (or legacy `bionic/…`, `local/…`, `model-guard/…`) → engine and model id. */
export function parseModel(entry: string): { engine: 'local' | 'cloud'; modelId: string } {
  if (EVE_MODE === 'cloud') {
    return { engine: 'cloud', modelId: entry };
  }
  return { engine: 'local', modelId: entry.replace(/^(?:local|model-guard|bionic)\//i, '') };
}

let activeProvider: ReturnType<typeof createOpenAICompatible> | undefined;

function provider() {
  activeProvider ??= createOpenAICompatible({
    name: EVE_MODE === 'cloud' ? 'cloud' : 'local',
    baseURL: MODEL_URL,
    ...(EVE_API_KEY ? { apiKey: EVE_API_KEY } : {}),
    includeUsage: true,
    fetch: localFetch,
  });
  return activeProvider;
}

/**
 * The AI SDK model for a chain entry. The provider package ships its own copy of the provider types, newer than the
 * one eve and `ai` were built with; the object is the same at runtime, so it is typed as `ai`'s model.
 */
export function languageModel(entry: string): Exclude<LanguageModel, string> {
  const { modelId } = parseModel(entry);
  return provider().chatModel(modelId) as unknown as Exclude<LanguageModel, string>;
}

/**
 * Which chain entry a `step.started` model id belongs to. eve reports a direct model as its bare id or prefixed with
 * the provider name, so both forms match.
 */
export function chainIndexOf(modelId: string): number {
  const exact = MODEL_CHAIN.indexOf(modelId);
  if (exact !== -1) return exact;
  return MODEL_CHAIN.findIndex((entry) => {
    const { engine, modelId: id } = parseModel(entry);
    return modelId === id || modelId === `${engine}.chat/${id}` || modelId.endsWith(`/${id}`) || modelId.endsWith(`:${id}`);
  });
}

export interface ModelSelection {
  model: Exclude<LanguageModel, string>;
  modelContextWindowTokens: number;
}

/** Selection for chain position `index`. */
export function modelSelection(index: number): ModelSelection {
  const entry = MODEL_CHAIN[clampIndex(index)]!;
  return { model: languageModel(entry), modelContextWindowTokens: contextWindowFor(entry) };
}

const hintFresh = () => processHint.at > 0 && Date.now() - processHint.at < EVE_MODEL_RECOVER_MS;

/** Chain position for the current session: durable state, else the process-wide hint, else the primary. */
export function currentIndex(): number {
  let s: ReturnType<typeof modelState.get> | undefined;
  try {
    s = modelState.get();
  } catch {
    // Outside an eve session context (e.g. compile-time evaluation): no durable state to read.
  }
  if (s && s.failures > 0) {
    if (s.index > 0 && Date.now() - s.lastFailureAt >= EVE_MODEL_RECOVER_MS) return 0;
    return clampIndex(s.index);
  }
  return hintFresh() ? clampIndex(processHint.index) : 0;
}

/**
 * Dynamic model, resolved for every step so a mid-turn failure switches model for the retried step. Only
 * `step.started`: eve stores session and turn selections and accepts only model id strings there, while a direct
 * provider model is a live object.
 */
export const dynamicModel = defineDynamic({
  events: {
    'step.started': () => modelSelection(currentIndex()),
  },
});

/** Shared agent config: dynamic model, earlier compaction than eve's 0.9 default, no per-session token ceiling. */
export const modelConfig = {
  model: dynamicModel,
  compaction: { thresholdPercent: 0.8 },
  limits: { maxInputTokensPerSession: false as const, maxOutputTokensPerSession: false as const },
} as const;
