import { defineState } from 'eve/context';
import { guardLabId } from './guards.ts';

/**
 * Active labSessionId propagation across Eve and her subagents (`explainer`, `fixer`).
 *
 * Every user message from the web/evals starts with `[NetBench context]\nlabSessionId=<uuid>`.
 * Subagents start with a fresh chat and sometimes omit `labId` or pass `"default"`. Capturing the
 * active id on `message.received` (and on any valid tool call) and looking it up through
 * `ctx.session.parent` guarantees a subagent always resolves the real active lab session.
 */

const activeLabState = defineState<string | null>('netbench.active-lab-session', () => null);

const MAX_SESSIONS = 512;
const sessionLabs = new Map<string, string>();

/** Names models invent when they forget the real UUID from `[NetBench context]`. */
const PLACEHOLDER_RE = /^(?:default|current|active|lab|labid|lab-?session-?id|session|sessionid|none|null|undefined|string|<.*>|\{.*\})$/i;

export const isPlaceholderLabId = (value: string | undefined | null): boolean => {
  const trimmed = value?.trim() ?? '';
  return !trimmed || PLACEHOLDER_RE.test(trimmed);
};

/** Extracts `labSessionId=...` (or `labId=...`) from a `[NetBench context]` block or delegated brief. */
export function extractLabSessionId(text: string): string | null {
  const m = /\b(?:labSessionId|labId)\s*[=:]\s*["'`]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9][A-Za-z0-9_.:-]{2,80})["'`]?/i.exec(
    text,
  );
  const candidate = m?.[1]?.trim();
  if (!candidate || isPlaceholderLabId(candidate)) return null;
  return candidate;
}

function setSessionMap(sessionId: string | undefined, labId: string): void {
  if (!sessionId) return;
  if (sessionLabs.has(sessionId)) sessionLabs.delete(sessionId);
  sessionLabs.set(sessionId, labId);
  while (sessionLabs.size > MAX_SESSIONS) {
    const oldest = sessionLabs.keys().next().value;
    if (oldest !== undefined) sessionLabs.delete(oldest);
  }
}

export interface LabSessionLike {
  readonly id?: string;
  readonly parent?: {
    readonly sessionId?: string;
    readonly rootSessionId?: string;
  };
}

export interface LabContextLike {
  readonly session?: LabSessionLike;
}

/** Records the active lab session id in durable session state (when available) and in the process map. */
export function rememberLabSession(labId: string, ctx?: LabContextLike): void {
  const trimmed = labId.trim();
  if (isPlaceholderLabId(trimmed)) return;
  try {
    activeLabState.update(() => trimmed);
  } catch {
    // Outside a managed eve step context (e.g. unit tests calling tools directly).
  }
  setSessionMap(ctx?.session?.id, trimmed);
  setSessionMap(ctx?.session?.parent?.sessionId, trimmed);
  setSessionMap(ctx?.session?.parent?.rootSessionId, trimmed);
}

/** Looks up the bound lab session id for the current session or its delegating parent/root session. */
export function boundLabSession(ctx?: LabContextLike): string | null {
  try {
    const durable = activeLabState.get();
    if (durable && !isPlaceholderLabId(durable)) return durable;
  } catch {
    // Outside a managed eve step context.
  }
  const s = ctx?.session;
  for (const key of [s?.id, s?.parent?.sessionId, s?.parent?.rootSessionId]) {
    if (!key) continue;
    const found = sessionLabs.get(key);
    if (found && !isPlaceholderLabId(found)) return found;
  }
  return null;
}

/**
 * Resolves a tool's `labId`: uses an explicit non-placeholder value (and remembers it), otherwise falls back to the
 * bound active lab session id of this session or its parent. Throws `GuardError` if neither yields a valid id.
 */
export function resolveLabId(inputLabId: string | undefined, ctx?: LabContextLike): string {
  if (!isPlaceholderLabId(inputLabId)) {
    const checked = guardLabId(inputLabId!);
    rememberLabSession(checked, ctx);
    return checked;
  }
  const bound = boundLabSession(ctx);
  if (bound) return guardLabId(bound);
  return guardLabId(inputLabId ?? '');
}

/** Like `resolveLabId`, but returns `undefined` instead of throwing when no lab is bound (for optional diagnostics). */
export function resolveOptionalLabId(inputLabId: string | undefined, ctx?: LabContextLike): string | undefined {
  if (!isPlaceholderLabId(inputLabId)) {
    const checked = guardLabId(inputLabId!);
    rememberLabSession(checked, ctx);
    return checked;
  }
  const bound = boundLabSession(ctx);
  return bound ? guardLabId(bound) : undefined;
}

/** Test helper: clears the in-process session map between test cases. */
export function resetLabSessions(): void {
  sessionLabs.clear();
}
