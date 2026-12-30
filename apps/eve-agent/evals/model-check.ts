import type { RunReport } from './report.ts';

interface ModelGuardModel {
  id: string;
  provider?: string;
  state?: string;
  unavailable?: string | null;
}

interface BionicModel {
  id: string;
  state?: string;
  quantization?: string;
  loaded_context_length?: number;
}

export interface ModelCheckOptions {
  server: string;
  modelId: string;
  contextTokens: number;
  fetchImpl?: typeof fetch;
}

/**
 * Verifies that the target model is already loaded before starting an eval run.
 * Queries Model Guard (`GET /api/models` with `X-Model-Guard: 1`) first; if that route returns 404 (for example,
 * when overridden to talk directly to Bionic :1235), falls back to Bionic's `GET /api/v0/models`.
 */
export async function readModelInfo({
  server,
  modelId,
  contextTokens,
  fetchImpl = fetch,
}: ModelCheckOptions): Promise<RunReport['model']> {
  const base = server.replace(/\/+$/, '');
  const origin = base.replace(/\/v1$/, '');

  const mg = await fetchImpl(`${origin}/api/models`, {
    headers: { 'X-Model-Guard': '1' },
    signal: AbortSignal.timeout(5000),
  });
  if (mg.ok) {
    const body = (await mg.json()) as { models?: ModelGuardModel[] };
    if (Array.isArray(body.models)) {
      const found = body.models.find((m) => m.id === modelId);
      if (found?.state !== 'loaded' || found.unavailable) {
        const detail = found?.unavailable ? `unavailable: ${found.unavailable}` : `state: ${found?.state ?? 'missing'}`;
        throw new Error(
          `${modelId} is not loaded at ${base} (${detail}). Load it first: loading a second model would fill the Mac's memory.`,
        );
      }
      return { id: modelId, provider: found.provider, contextTokens, server: base };
    }
  } else if (mg.status !== 404) {
    throw new Error(`Model Guard status check failed: HTTP ${mg.status} from ${origin}/api/models`);
  }

  // Fallback for direct Bionic overrides (`EVE_MODEL_URL=http://127.0.0.1:1235/v1`).
  const r = await fetchImpl(`${origin}/api/v0/models`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) {
    throw new Error(`Model status check failed: HTTP ${r.status} from ${origin}/api/v0/models`);
  }
  const found = ((await r.json()) as { data?: BionicModel[] }).data?.find((m) => m.id === modelId);
  if (found?.state !== 'loaded') {
    throw new Error(`${modelId} is not loaded at ${base}. Load it first: loading a second model would fill the Mac's memory.`);
  }
  return {
    id: modelId,
    provider: 'bionic',
    quantization: found.quantization,
    contextTokens: found.loaded_context_length ?? contextTokens,
    server: base,
  };
}
