import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { defineDynamic } from 'eve';
import { Agent, fetch as undiciFetch } from 'undici';
import { modelState, processHint } from './model-state.ts';

/**
 * Model selection for Eve and her subagents: Bionic only (LM Studio's app, OpenAI-compatible on :1235), on the Mac
 * that runs Eve. Nothing goes to a cloud provider, and since 2026-12-10 nothing goes to Ollama either: the owner moved
 * every app on the Mac to Bionic, because Ollama's 9B loading next to Bionic's Qwen4 made the Mac swap.
 *
 * When Bionic is down or hung, a model call fails within seconds with "The local model is unavailable …" (see
 * `bionicFetch`) instead of waiting; the drawer shows that message after its re-sends. When Bionic's shared context
 * is full, it is busy or its engine errors, the call is retried once and then fails with a plain explanation.
 *
 * Entries are `bionic/<model id>` (a bare id means the same). EVE_FALLBACK_MODELS can list other Bionic models; the
 * hook in lib/model-fallback-hook.ts then moves a session to the next one when a step fails, and back to the primary
 * after EVE_MODEL_RECOVER_MS. `ollama/…` entries are ignored with a warning.
 *
 * Overrides: EVE_MODEL (primary), EVE_FALLBACK_MODELS (comma list), EVE_BIONIC_URL, EVE_CONTEXT_TOKENS (cap),
 * EVE_MODEL_RECOVER_MINUTES, EVE_MODEL_TIMEOUT_MS.
 */

/**
 * Qwen4 35B A3B: Bionic keeps it loaded on the GPU all the time, about 44 tokens/s, reasoning in `reasoning_content`
 * and JSON tool calls. It replaced Qwen3.8 9B on 2026-12-09.
 */
const DEFAULT_MODEL = 'bionic/qwen4-35b-a3b-gsq-rco';

/**
 * Context windows (tokens) Eve assumes per model; compaction starts at 80 % of it. Bionic serves Qwen4 with one
 * 65,536-token pool shared by every request at once (4 slots, unified KV cache), and OpenCode alone often uses about
 * 50k of it. At 65,536 Eve would let one conversation grow to about 52k before compacting and overflow that pool, so
 * Eve stays at 32,768 (compaction at about 26k; the first prompt is about 9,300).
 */
const CONTEXT_WINDOW: Record<string, number> = {
  'bionic/qwen4-35b-a3b-gsq-rco': 32_768,
};

const BIONIC_URL = (process.env.EVE_BIONIC_URL?.trim() || 'http://127.0.0.1:1235/v1').replace(/\/+$/, '');

/**
 * Bionic runs 4 requests at once and queues the rest, so a step can wait for its first byte while other apps' turns
 * run. Node's fetch would give up after 5 minutes without headers; this waits EVE_MODEL_TIMEOUT_MS (default 5
 * minutes) for headers and between streamed chunks. A refused connection fails within 5 seconds.
 */
const MODEL_TIMEOUT_MS = Math.max(60_000, Number(process.env.EVE_MODEL_TIMEOUT_MS) || 5 * 60_000);
const dispatcher = new Agent({ headersTimeout: MODEL_TIMEOUT_MS, bodyTimeout: MODEL_TIMEOUT_MS, connectTimeout: 5_000 });

/** Start of every "Bionic cannot answer" error, so the drawer and the logs show one plain sentence. */
export const MODEL_UNAVAILABLE = 'The local model is unavailable';

/** How long a successful probe of `GET /models` is trusted before the next model call probes again. */
const PROBE_TTL_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
let probedOkAt = 0;

/** null when Bionic answers `GET /models` within 5 s; otherwise why not. A hung Bionic fails here, not after minutes. */
async function probeBionic(): Promise<string | null> {
  if (Date.now() - probedOkAt < PROBE_TTL_MS) return null;
  try {
    const r = await undiciFetch(`${BIONIC_URL}/models`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await r.body?.cancel();
    if (!r.ok) return `HTTP ${r.status} from ${BIONIC_URL}/models`;
    probedOkAt = Date.now();
    return null;
  } catch (err) {
    return describeFailure(err, PROBE_TIMEOUT_MS);
  }
}

function describeFailure(err: unknown, timeoutMs: number): string {
  const e = err as { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = e?.cause?.code || e?.code || '';
  if (e?.name === 'TimeoutError' || /TIMEOUT/.test(code)) return `no answer from ${BIONIC_URL} within ${Math.round(timeoutMs / 1000)} s`;
  if (code === 'ECONNREFUSED') return `nothing is listening at ${BIONIC_URL}`;
  return `${code || e?.name || 'error'} at ${BIONIC_URL}: ${(e?.cause?.message || e?.message || String(err)).slice(0, 160)}`;
}

const unavailable = (why: string) =>
  new Error(`${MODEL_UNAVAILABLE} (Bionic: ${why}). Eve runs only on this Mac's local model; try again once Bionic answers.`);

/** Bionic's answer when its shared context pool is full or every slot is taken. Worth one retry. */
const CONTEXT_FULL_RE = /context (size|length|window)[^.]*exceed|exceed[^.]*context|context size has been exceeded/i;
const BUSY_RE = /busy|overloaded|no (free|available) slot|too many requests|model is (still )?loading/i;
/** Bionic's engine itself failed (on 2026-12-10 it answered every request 400 "Compute error" for a while). */
const ENGINE_ERROR_RE = /compute error|engine protocol|channel error|server_error|not loaded|failed to load/i;
const RETRY_DELAY_MS = 3_000;

const isAbort = (err: unknown, init?: RequestInit) =>
  Boolean(init?.signal?.aborted) || (err as { name?: string })?.name === 'AbortError';

/**
 * fetch for every model call: probe Bionic first, turn a connection failure or timeout into MODEL_UNAVAILABLE, and
 * retry once (after 3 s) when Bionic answers 400/429/5xx because its shared context is full, it is busy or its engine
 * failed.
 */
async function bionicFetch(input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) {
  const down = await probeBionic();
  if (down) throw unavailable(down);
  for (let attempt = 1; ; attempt++) {
    let res: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      res = await undiciFetch(input, { ...init, dispatcher });
    } catch (err) {
      if (isAbort(err, init as RequestInit)) throw err;
      probedOkAt = 0;
      throw unavailable(describeFailure(err, MODEL_TIMEOUT_MS));
    }
    if (res.ok || !(res.status === 400 || res.status === 429 || res.status >= 500)) return res;
    const body = await res.clone().text().catch(() => '');
    const full = CONTEXT_FULL_RE.test(body);
    const busy = !full && (res.status === 429 || res.status === 503 || BUSY_RE.test(body));
    const broken = !full && !busy && ENGINE_ERROR_RE.test(body);
    if (!full && !busy && !broken) return res;
    const kind = full ? 'context full' : busy ? 'busy' : 'engine error';
    if (attempt === 1) {
      console.warn(`[eve] Bionic answered ${res.status} (${kind}); retrying once in ${RETRY_DELAY_MS / 1000} s`);
      await res.body?.cancel().catch(() => {});
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      continue;
    }
    if (broken) {
      probedOkAt = 0;
      throw unavailable(`its engine failed: ${(/"message\\?":\\?"([^"\\]+)/.exec(body)?.[1] || body).slice(0, 120)}`);
    }
    throw new Error(
      full
        ? `${MODEL_UNAVAILABLE} right now: Bionic's context is full (its 64K pool is shared with other apps on this Mac). Try again in a minute, or start a new chat if this one is long.`
        : `${MODEL_UNAVAILABLE} right now: Bionic is busy with other requests (HTTP ${res.status}). Try again in a minute.`,
    );
  }
}

const localFetch = bionicFetch as unknown as typeof fetch;

const list = (raw: string | undefined) =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** `ollama/…` entries from an old configuration are dropped: Eve runs on Bionic only. */
const bionicOnly = (entries: string[]) =>
  entries.filter((entry) => {
    if (!/^ollama\//i.test(entry)) return true;
    console.warn(`[eve] ignoring model ${entry}: Eve runs on Bionic only (no Ollama since 2026-12-10)`);
    return false;
  });

export const EVE_MODEL = bionicOnly([process.env.EVE_MODEL?.trim() || ''])[0] || DEFAULT_MODEL;

const fallbacks = bionicOnly(list(process.env.EVE_FALLBACK_MODELS));

/** Primary first, then fallbacks, no duplicates. Never empty. */
export const MODEL_CHAIN: readonly string[] = [...new Set([EVE_MODEL, ...fallbacks])];

/** Upper bound for the context window Eve assumes (compaction starts at 80 % of it). */
export const EVE_CONTEXT_TOKENS = Math.max(16_000, Number(process.env.EVE_CONTEXT_TOKENS) || 32_768);

/** After this long on a fallback model, the session tries the primary again. */
export const EVE_MODEL_RECOVER_MS = Math.max(1, Number(process.env.EVE_MODEL_RECOVER_MINUTES) || 15) * 60_000;

export const contextWindowFor = (model: string): number => Math.min(CONTEXT_WINDOW[model] ?? EVE_CONTEXT_TOKENS, EVE_CONTEXT_TOKENS);

export const clampIndex = (i: number): number => (Number.isFinite(i) && i > 0 ? Math.min(Math.trunc(i), MODEL_CHAIN.length - 1) : 0);

/** `bionic/qwen…` → engine and model id. A bare id is a Bionic model too. */
export function parseModel(entry: string): { engine: 'bionic'; modelId: string } {
  return { engine: 'bionic', modelId: entry.startsWith('bionic/') ? entry.slice('bionic/'.length) : entry };
}

let bionic: ReturnType<typeof createOpenAICompatible> | undefined;

function provider() {
  // Bionic listens on loopback and accepts any key. includeUsage asks for token counts in the stream.
  bionic ??= createOpenAICompatible({ name: 'bionic', baseURL: BIONIC_URL, includeUsage: true, fetch: localFetch });
  return bionic;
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
