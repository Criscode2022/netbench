import { afterEach, describe, expect, it, vi } from 'vitest';
import { readModelInfo } from '../evals/model-check.ts';

async function loadModel(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  for (const k of [
    'EVE_MODEL',
    'EVE_FALLBACK_MODELS',
    'EVE_MODEL_URL',
    'EVE_BIONIC_URL',
    'EVE_CONTEXT_TOKENS',
    'EVE_API_KEY',
    'OPENROUTER_API_KEY',
    'GROQ_API_KEY',
    'GEMINI_API_KEY',
    'EVE_OFFLINE_FALLBACK',
  ]) {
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

describe('Eve optional cloud LLM key slot & graceful offline fallback', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('activates cloud mode for EVE_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY, and GEMINI_API_KEY', async () => {
    const custom = await loadModel({
      EVE_API_KEY: 'sk-custom-123',
      EVE_MODEL_URL: 'https://llm.example.com/v1/',
      EVE_MODEL: 'custom/free-model',
    });
    expect(custom.EVE_MODE).toBe('cloud');
    expect(custom.EVE_CLOUD_PROVIDER).toBe('custom');
    expect(custom.EVE_API_KEY).toBe('sk-custom-123');
    expect(custom.MODEL_URL).toBe('https://llm.example.com/v1');
    expect(custom.EVE_MODEL).toBe('custom/free-model');
    expect(custom.parseModel(custom.EVE_MODEL)).toEqual({ engine: 'cloud', modelId: 'custom/free-model' });

    const groq = await loadModel({ GROQ_API_KEY: 'gsk_test_key', EVE_OFFLINE_FALLBACK: 'true' });
    expect(groq.EVE_MODE).toBe('cloud');
    expect(groq.EVE_CLOUD_PROVIDER).toBe('groq');
    expect(groq.MODEL_URL).toBe('https://api.groq.com/openai/v1');
    expect(groq.EVE_MODEL).toBe('llama-3.3-70b-versatile');

    const openrouter = await loadModel({ OPENROUTER_API_KEY: 'sk-or-test' });
    expect(openrouter.EVE_MODE).toBe('cloud');
    expect(openrouter.EVE_CLOUD_PROVIDER).toBe('openrouter');
    expect(openrouter.MODEL_URL).toBe('https://openrouter.ai/api/v1');
    expect(openrouter.EVE_MODEL).toBe('openrouter/free');

    const gemini = await loadModel({ GEMINI_API_KEY: 'AIzaTestKey' });
    expect(gemini.EVE_MODE).toBe('cloud');
    expect(gemini.EVE_CLOUD_PROVIDER).toBe('gemini');
    expect(gemini.MODEL_URL).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(gemini.EVE_MODEL).toBe('gemini-2.5-flash');
  });

  it('sends Authorization: Bearer <key> and skips local Model Guard /models pre-probe in cloud mode', async () => {
    const m = await loadModel({ GROQ_API_KEY: 'gsk_secret_slot' });
    const calls: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: { headers?: Record<string, string> }) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), auth: headers.get('authorization') });
      return new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Cloud reply' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as Parameters<typeof m.createModelFetch>[0]['fetchImpl'];

    const cloudFetch = m.createModelFetch({ fetchImpl, retryDelayMs: 1 });
    const res = await cloudFetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'llama-3.3-70b-versatile', messages: [{ role: 'user', content: 'ping fails' }] }),
    });

    expect(res.status).toBe(200);
    expect(calls).toEqual([
      { url: 'https://api.groq.com/openai/v1/chat/completions', auth: 'Bearer gsk_secret_slot' },
    ]);
  });

  it('returns an immediate friendly fallback message without network calls when EVE_OFFLINE_FALLBACK=true', async () => {
    const m = await loadModel({ EVE_OFFLINE_FALLBACK: 'true' });
    expect(m.EVE_MODE).toBe('offline-fallback');

    const networkSpy = vi.fn();
    const offlineFetch = m.createModelFetch({
      fetchImpl: networkSpy as unknown as Parameters<typeof m.createModelFetch>[0]['fetchImpl'],
    });

    const esBody = JSON.stringify({
      model: 'pack-of-pups-exact',
      stream: true,
      messages: [
        {
          role: 'user',
          content: '[NetBench context]\nlabSessionId=abc\nUse labId=labSessionId.\n\n¿Por qué no funciona el ping entre PC1 y PC2?',
        },
      ],
    });
    const esRes = await offlineFetch('http://127.0.0.1:18090/v1/chat/completions', { method: 'POST', body: esBody });
    expect(esRes.status).toBe(200);
    expect(esRes.headers.get('content-type')).toContain('text/event-stream');
    const esSse = await esRes.text();
    expect(esSse).toContain('Mac mini');
    expect(esSse).toContain('100% activo e interactivo');
    expect(esSse).toContain('data: [DONE]');

    const enBody = JSON.stringify({
      model: 'pack-of-pups-exact',
      stream: false,
      messages: [
        {
          role: 'user',
          content: '[NetBench context]\nlabSessionId=abc\n\nWhy does PC1 fail to ping PC2?',
        },
      ],
    });
    const enRes = await offlineFetch('http://127.0.0.1:18090/v1/chat/completions', { method: 'POST', body: enBody });
    expect(enRes.status).toBe(200);
    const enJson = (await enRes.json()) as { choices: { message: { content: string } }[] };
    expect(enJson.choices[0].message.content).toContain("Cristian's Mac mini");
    expect(enJson.choices[0].message.content).toContain('100% live and interactive');
    expect(networkSpy).not.toHaveBeenCalled();
  });

  it('falls back gracefully when local Model Guard fails fast with ECONNREFUSED, unless EVE_OFFLINE_FALLBACK=false', async () => {
    const connRefused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const failingFetch = (async () => {
      throw connRefused;
    }) as unknown as Parameters<Awaited<ReturnType<typeof loadModel>>['createModelFetch']>[0]['fetchImpl'];

    const localDefault = await loadModel();
    expect(localDefault.EVE_MODE).toBe('local');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const f = localDefault.createModelFetch({ fetchImpl: failingFetch, probeTimeoutMs: 200 });
      const res = await f('http://127.0.0.1:18090/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'pack-of-pups-exact',
          messages: [{ role: 'user', content: 'Help me fix the wrong gateway on PC2' }],
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { choices: { message: { content: string } }[] };
      expect(json.choices[0].message.content).toContain('Eve AI is currently paused');
    } finally {
      warn.mockRestore();
    }

    const strictLocal = await loadModel({ EVE_OFFLINE_FALLBACK: 'false' });
    const strictFetch = strictLocal.createModelFetch({ fetchImpl: failingFetch, probeTimeoutMs: 200 });
    await expect(
      strictFetch('http://127.0.0.1:18090/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'pack-of-pups-exact', messages: [{ role: 'user', content: 'hi' }] }),
      }),
    ).rejects.toThrow(/The local model is unavailable/);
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
