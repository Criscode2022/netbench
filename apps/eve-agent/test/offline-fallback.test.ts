import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectLanguage, extractUserText } from '../agent/lib/offline-fallback.mjs';
import { createOfflineEveServer } from '../offline-server.mjs';

interface StreamEvent {
  type: string;
  meta?: { id?: string; at?: string };
  data?: { message?: string; messageSoFar?: string; wait?: string };
}

function parseNdjson(raw: string): StreamEvent[] {
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as StreamEvent);
}

describe('offline fallback language detection', () => {
  it('strips the English [NetBench context] block before detecting Spanish vs English', () => {
    const ctx =
      '[NetBench context]\nlabSessionId=1111\nlabName=Wrong gateway\nUse labId=labSessionId on every tool.';
    expect(extractUserText(`${ctx}\n\nHola, explica el fallo del ping`)).toBe('Hola, explica el fallo del ping');
    expect(detectLanguage(`${ctx}\n\nHola, explica el fallo del ping`)).toBe('es');
    expect(detectLanguage(`${ctx}\n\n¿Por qué falla PC1?`)).toBe('es');
    expect(detectLanguage(`${ctx}\n\nWhy does PC1 fail to ping PC2?`)).toBe('en');
    expect(detectLanguage(`${ctx}\n\n10.0.0.10?`, 'es-ES,es;q=0.9')).toBe('es');
    expect(detectLanguage(`${ctx}\n\n10.0.0.10?`, 'en-US,en;q=0.9')).toBe('en');
  });
});

describe('Eve offline-fallback HTTP/NDJSON server', () => {
  let server: ReturnType<typeof createOfflineEveServer>;
  let baseUrl: string;

  beforeAll(async () => {
    server = createOfflineEveServer({ mode: 'offline-fallback' });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('serves HTTP 200 health with mode=offline-fallback and CORS preflight', async () => {
    const health = await fetch(`${baseUrl}/eve/v1/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('access-control-allow-origin')).toBe('*');
    expect(await health.json()).toEqual({ ok: true, status: 'ready', mode: 'offline-fallback' });

    const preflight = await fetch(`${baseUrl}/eve/v1/session`, {
      method: 'OPTIONS',
      headers: { origin: 'https://netbench.cristiancode.dev', 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('streams a Spanish reply and handles an English follow-up on the same session', async () => {
    const created = await fetch(`${baseUrl}/eve/v1/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: '[NetBench context]\nlabSessionId=abc\n\nPor favor arregla el gateway de PC2',
      }),
    });
    expect(created.status).toBe(202);
    const { sessionId } = (await created.json()) as { ok: boolean; sessionId: string };
    expect(sessionId).toBeTruthy();

    const stream1 = await fetch(`${baseUrl}/eve/v1/session/${sessionId}/stream?startIndex=0`);
    expect(stream1.status).toBe(200);
    expect(stream1.headers.get('content-type')).toContain('application/x-ndjson');
    const events1 = parseNdjson(await stream1.text());
    expect(events1.map((e) => e.type)).toEqual([
      'turn.started',
      'message.appended',
      'message.completed',
      'turn.completed',
      'session.waiting',
    ]);
    const completed1 = events1.find((e) => e.type === 'message.completed');
    expect(completed1?.data?.message).toContain('Eve IA está en pausa temporalmente');
    expect(completed1?.data?.message).toContain('Mac mini');

    // Follow-up in English: open stream right before POST just like eve-client.ts does.
    const stream2Promise = fetch(`${baseUrl}/eve/v1/session/${sessionId}/stream?startIndex=${events1.length}`);
    const followUp = await fetch(`${baseUrl}/eve/v1/session/${sessionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '[NetBench context]\nlabSessionId=abc\n\nExplain why ping failed' }),
    });
    expect(followUp.status).toBe(202);

    const stream2 = await stream2Promise;
    expect(stream2.status).toBe(200);
    const events2 = parseNdjson(await stream2.text());
    const completed2 = events2.find((e) => e.type === 'message.completed');
    expect(completed2?.data?.message).toContain('Eve AI is currently paused');
    expect(completed2?.data?.message).toContain('100% live and interactive');

    const cancel = await fetch(`${baseUrl}/eve/v1/session/${sessionId}/cancel`, { method: 'POST', body: '{}' });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({ ok: true, status: 'no_active_turn' });

    const reset = await fetch(`${baseUrl}/eve/v1/session/${sessionId}/reset`, { method: 'POST', body: '{}' });
    expect(reset.status).toBe(200);

    const gone = await fetch(`${baseUrl}/eve/v1/session/${sessionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'after reset' }),
    });
    expect(gone.status).toBe(409);
  });
});
