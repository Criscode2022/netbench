/**
 * Lightweight, zero-disk HTTP + NDJSON server implementing Eve v1's exact protocol for
 * `EVE_OFFLINE_FALLBACK=true` deployments on shared Node.js hosting (e.g. Hostinger Node.js 24).
 *
 * Serves the same endpoints that `apps/web/src/app/eve-client.ts` consumes:
 *   GET|HEAD /eve/v1/health (and /health, /) -> 200 { ok: true, status: "ready", mode: "offline-fallback" }
 *   GET      /eve/v1/info
 *   POST     /eve/v1/session
 *   POST     /eve/v1/session/:id
 *   GET      /eve/v1/session/:id/stream?startIndex=N
 *   POST     /eve/v1/session/:id/cancel
 *   POST     /eve/v1/session/:id/reset | /clear | /compact
 */
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { offlineFallbackReply } from './agent/lib/offline-fallback.mjs';

const MAX_SESSIONS = 500;
const SESSION_TTL_MS = 60 * 60_000;
const STREAM_WAIT_MS = 5_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function stamp(event) {
  return {
    ...event,
    meta: {
      at: new Date().toISOString(),
      id: randomUUID(),
    },
  };
}

function corsHeaders(req) {
  const reqHeaders = req.headers['access-control-request-headers'];
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,HEAD,POST,OPTIONS',
    'access-control-allow-headers': typeof reqHeaders === 'string' && reqHeaders ? reqHeaders : 'content-type,authorization',
    'access-control-expose-headers': '*',
    'access-control-max-age': '600',
  };
}

function sendJson(req, res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...corsHeaders(req),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Expected a JSON object.'), { status: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function hasValidMessage(message) {
  if (typeof message === 'string') return message.length > 0;
  if (Array.isArray(message)) {
    return message.some((p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string' && p.text.length > 0);
  }
  return false;
}

export function createOfflineEveServer(opts = {}) {
  const mode = opts.mode || 'offline-fallback';
  /** @type {Map<string, { id: string, createdAt: number, updatedAt: number, sequence: number, events: any[], waiters: Set<() => void> }>} */
  const sessions = new Map();

  function pruneSessions() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.updatedAt > SESSION_TTL_MS) {
        sessions.delete(id);
      }
    }
    while (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (!oldest) break;
      sessions.delete(oldest);
    }
  }

  function appendFallbackTurn(session, rawMessage, acceptLanguage) {
    session.sequence += 1;
    session.updatedAt = Date.now();
    const seq = session.sequence;
    const turnId = randomUUID();
    const text = offlineFallbackReply(rawMessage, acceptLanguage);
    session.events.push(
      stamp({ type: 'turn.started', data: { sequence: seq, turnId } }),
      stamp({ type: 'message.appended', data: { messageDelta: text, messageSoFar: text, sequence: seq, stepIndex: 0, turnId } }),
      stamp({ type: 'message.completed', data: { message: text, sequence: seq, stepIndex: 0, turnId } }),
      stamp({ type: 'turn.completed', data: { sequence: seq, turnId } }),
      stamp({ type: 'session.waiting', data: { wait: 'next-user-message' } }),
    );
    for (const notify of session.waiters) notify();
  }

  return http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    if (
      (method === 'GET' || method === 'HEAD') &&
      (pathname === '/eve/v1/health' || pathname === '/health' || pathname === '/')
    ) {
      sendJson(req, res, 200, { ok: true, status: 'ready', mode });
      return;
    }

    if (method === 'GET' && pathname === '/eve/v1/info') {
      sendJson(req, res, 200, { ok: true, status: 'ready', mode, name: 'eve-agent' });
      return;
    }

    if (method === 'POST' && pathname === '/eve/v1/session') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(req, res, err.status || 400, { ok: false, error: err.message });
        return;
      }
      if (!hasValidMessage(body.message)) {
        sendJson(req, res, 400, { ok: false, error: "Missing or empty 'message' field." });
        return;
      }
      pruneSessions();
      const id = randomUUID();
      const session = { id, createdAt: Date.now(), updatedAt: Date.now(), sequence: 0, events: [], waiters: new Set() };
      sessions.set(id, session);
      appendFallbackTurn(session, body.message, req.headers['accept-language']);
      sendJson(req, res, 202, { ok: true, sessionId: id, status: 'accepted' }, { 'x-eve-session-id': id });
      return;
    }

    const sessionMatch = /^\/eve\/v1\/session\/([^/]+)(?:\/(stream|cancel|reset|clear|compact))?$/.exec(pathname);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2] || '';

      if (!action && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(req, res, err.status || 400, { ok: false, error: err.message });
          return;
        }
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(req, res, 409, { ok: false, code: 'session_not_active', error: 'The session is no longer active.' });
          return;
        }
        if (hasValidMessage(body.message)) {
          appendFallbackTurn(session, body.message, req.headers['accept-language']);
        } else if (!Array.isArray(body.inputResponses) || body.inputResponses.length === 0) {
          sendJson(req, res, 400, { ok: false, error: "Expected a non-empty 'message' or 'inputResponses' array." });
          return;
        }
        sendJson(req, res, 202, { ok: true, sessionId, status: 'accepted' }, { 'x-eve-session-id': sessionId });
        return;
      }

      if (action === 'stream' && method === 'GET') {
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(req, res, 404, { ok: false, error: 'Session not found.' });
          return;
        }
        const startRaw = url.searchParams.get('startIndex');
        let startIndex = 0;
        if (startRaw !== null) {
          const parsed = Number(startRaw);
          if (!/^-?\d+$/.test(startRaw) || !Number.isSafeInteger(parsed)) {
            sendJson(req, res, 400, { ok: false, error: 'Expected startIndex to be an integer.' });
            return;
          }
          startIndex = parsed < 0 ? Math.max(0, session.events.length + parsed) : parsed;
        }

        const headers = {
          ...corsHeaders(req),
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          'x-accel-buffering': 'no',
          'x-eve-session-id': sessionId,
          'x-eve-stream-format': 'ndjson',
          'x-eve-stream-version': '24',
        };
        if (url.searchParams.get('includeTailIndex') === '1' || url.searchParams.get('includeTailIndex') === 'true') {
          headers['x-eve-stream-tail-index'] = String(Math.max(0, session.events.length - 1));
        }

        res.writeHead(200, headers);
        res.write('\n');

        let cursor = startIndex;
        const flush = () => {
          let sawWaiting = false;
          while (cursor < session.events.length) {
            const ev = session.events[cursor++];
            res.write(`${JSON.stringify(ev)}\n`);
            if (ev.type === 'session.waiting') sawWaiting = true;
          }
          return sawWaiting;
        };

        if (flush()) {
          res.end();
          return;
        }

        // Wait briefly for a concurrent follow-up POST on the same session (eve-client opens the stream right before POST).
        let timer = null;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          timer = null;
          session.waiters.delete(onUpdate);
        };
        const onUpdate = () => {
          if (flush()) {
            cleanup();
            if (!res.writableEnded) res.end();
          }
        };
        session.waiters.add(onUpdate);
        timer = setTimeout(() => {
          cleanup();
          if (!res.writableEnded) res.end();
        }, STREAM_WAIT_MS);
        req.on('close', cleanup);
        return;
      }

      if (action === 'cancel' && method === 'POST') {
        sendJson(req, res, 200, { ok: true, status: 'no_active_turn' });
        return;
      }

      if (action === 'reset' && method === 'POST') {
        const existed = sessions.delete(sessionId);
        sendJson(
          req,
          res,
          200,
          existed ? { ok: true, previousSessionId: sessionId, status: 'reset' } : { ok: true, status: 'no_active_session' },
        );
        return;
      }

      if ((action === 'clear' || action === 'compact') && method === 'POST') {
        const exists = sessions.has(sessionId);
        sendJson(
          req,
          res,
          200,
          exists ? { ok: true, sessionId, status: 'accepted' } : { ok: true, status: 'no_active_session' },
        );
        return;
      }
    }

    sendJson(req, res, 404, { ok: false, error: 'Not found.' });
  });
}
