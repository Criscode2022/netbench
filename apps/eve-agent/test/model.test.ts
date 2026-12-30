import { afterEach, describe, expect, it, vi } from 'vitest';
import { readModelInfo } from '../evals/model-check.ts';

async function loadModel(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  for (const k of ['EVE_MODEL', 'EVE_FALLBACK_MODELS', 'EVE_MODEL_URL', 'EVE_BIONIC_URL', 'EVE_CONTEXT_TOKENS']) {
    vi.stubEnv(k, env[k]);
  }
  return import('../agent/lib/model.ts');
}

describe('Eve local model configuration', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to Pack of Pups (exact) via Model Guard on :18090/v1 with 32K context', async () => {
    const m = await loadModel();
    expect(m.EVE_MODEL).toBe('pack-of-pups-exact');
    expect(m.MODEL_URL).toBe('http://127.0.0.1:18090/v1');
    expect(m.MODEL_CHAIN).toEqual(['pack-of-pups-exact']);
    expect(m.contextWindowFor(m.EVE_MODEL)).toBe(32_768);
    expect(m.parseModel('pack-of-pups-exact')).toEqual({ engine: 'local', modelId: 'pack-of-pups-exact' });
    expect(m.chainIndexOf('pack-of-pups-exact')).toBe(0);
    expect(m.chainIndexOf('local.chat/pack-of-pups-exact')).toBe(0);
  });

  it('accepts EVE_MODEL_URL and legacy EVE_BIONIC_URL / bionic/ prefix overrides, and ignores ollama/', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const m1 = await loadModel({ EVE_MODEL: 'bionic/qwen4-35b-a3b-gsq-rco', EVE_BIONIC_URL: 'http://127.0.0.1:1235/v1/' });
      expect(m1.MODEL_URL).toBe('http://127.0.0.1:1235/v1');
      expect(m1.parseModel(m1.EVE_MODEL)).toEqual({ engine: 'local', modelId: 'qwen4-35b-a3b-gsq-rco' });
      expect(m1.contextWindowFor(m1.EVE_MODEL)).toBe(32_768);

      const m2 = await loadModel({ EVE_MODEL: 'ollama/qwen3.5:9b', EVE_MODEL_URL: 'http://127.0.0.1:18090/v1/' });
      expect(m2.EVE_MODEL).toBe('pack-of-pups-exact');
      expect(m2.MODEL_URL).toBe('http://127.0.0.1:18090/v1');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('applies bounded reasoning_effort, max_tokens, and temperature defaults only to Pack of Pups requests', async () => {
    const m = await loadModel();
    const pups = JSON.parse(m.tuneLocalModelRequest(JSON.stringify({ model: 'pack-of-pups-exact', messages: [] })));
    expect(pups).toMatchObject({ model: 'pack-of-pups-exact', reasoning_effort: 'low', max_tokens: 4096, temperature: 0.4 });

    // Caller-supplied overrides are preserved.
    const custom = JSON.parse(
      m.tuneLocalModelRequest(JSON.stringify({ model: 'pack-of-pups-exact', reasoning_effort: 'high', max_tokens: 2048, temperature: 0.7 })),
    );
    expect(custom).toMatchObject({ reasoning_effort: 'high', max_tokens: 2048, temperature: 0.7 });

    // Non-Pack-of-Pups models are untouched.
    const qwenRaw = JSON.stringify({ model: 'qwen4-35b-a3b-gsq-rco', messages: [] });
    expect(m.tuneLocalModelRequest(qwenRaw)).toBe(qwenRaw);

    // Env overrides work cleanly.
    vi.stubEnv('EVE_REASONING_EFFORT', 'off');
    vi.stubEnv('EVE_MAX_TOKENS', '4096');
    vi.stubEnv('EVE_TEMPERATURE', '0.2');
    const envTuned = JSON.parse(m.tuneLocalModelRequest(JSON.stringify({ model: 'pack-of-pups-exact', messages: [] })));
    expect(envTuned).toMatchObject({ reasoning_effort: 'off', max_tokens: 4096, temperature: 0.2 });
  });

  it('detects reasoning-only / empty chat completions for retry', async () => {
    const m = await loadModel();
    expect(m.isEmptyCompletion(JSON.stringify({ choices: [{ message: { content: '', reasoning_content: 'thinking...' } }] }))).toBe(true);
    expect(m.isEmptyCompletion(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [] } }] }))).toBe(true);
    expect(m.isEmptyCompletion(JSON.stringify({ choices: [{ message: { content: 'Fixed.' } }] }))).toBe(false);
    expect(
      m.isEmptyCompletion(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: '1', type: 'function' }] } }] })),
    ).toBe(false);
  });
});

describe('eval model readiness check', () => {
  it('queries Model Guard /api/models with X-Model-Guard: 1 and accepts a loaded model', async () => {
    const calls: { url: string; header: string | null }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), header: headers.get('X-Model-Guard') });
      return new Response(
        JSON.stringify({
          models: [
            { id: 'qwen4-35b-a3b-gsq-rco', provider: 'bionic', state: 'unloaded', unavailable: null },
            { id: 'pack-of-pups-exact', provider: 'llama-server', state: 'loaded', locked: true, memoryGB: 13, unavailable: null },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const info = await readModelInfo({
      server: 'http://127.0.0.1:18090/v1',
      modelId: 'pack-of-pups-exact',
      contextTokens: 32_768,
      fetchImpl,
    });
    expect(calls).toEqual([{ url: 'http://127.0.0.1:18090/api/models', header: '1' }]);
    expect(info).toEqual({
      id: 'pack-of-pups-exact',
      provider: 'llama-server',
      contextTokens: 32_768,
      server: 'http://127.0.0.1:18090/v1',
    });
  });

  it('rejects an unloaded or unavailable model on Model Guard', async () => {
    const unloaded = (async () =>
      new Response(
        JSON.stringify({ models: [{ id: 'pack-of-pups-exact', provider: 'llama-server', state: 'unloaded', unavailable: null }] }),
        { status: 200 },
      )) as typeof fetch;

    await expect(
      readModelInfo({ server: 'http://127.0.0.1:18090/v1', modelId: 'pack-of-pups-exact', contextTokens: 32_768, fetchImpl: unloaded }),
    ).rejects.toThrow(/not loaded.*state: unloaded/);
  });

  it('falls back to Bionic /api/v0/models when /api/models returns 404', async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/models')) return new Response('not found', { status: 404 });
      return new Response(
        JSON.stringify({ data: [{ id: 'qwen4-35b-a3b-gsq-rco', state: 'loaded', quantization: 'Q4', loaded_context_length: 65536 }] }),
        { status: 200 },
      );
    }) as typeof fetch;

    const info = await readModelInfo({
      server: 'http://127.0.0.1:1235/v1',
      modelId: 'qwen4-35b-a3b-gsq-rco',
      contextTokens: 32_768,
      fetchImpl,
    });
    expect(info).toEqual({
      id: 'qwen4-35b-a3b-gsq-rco',
      provider: 'bionic',
      quantization: 'Q4',
      contextTokens: 65_536,
      server: 'http://127.0.0.1:1235/v1',
    });
  });
});
