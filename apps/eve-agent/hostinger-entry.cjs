'use strict';
/**
 * Hostinger Node.js 24 (LiteSpeed lsnode.js) CommonJS entrypoint for @netbench/eve-agent.
 *
 * - Compatible with LiteSpeed lsnode.js synchronous `require(entryFile)` (never hits ERR_REQUIRE_ASYNC_MODULE).
 * - Starts an HTTP server on `process.env.PORT` directly in Node.js without bash or `eve start` wrapper.
 * - When `mode === "offline-fallback"` (`EVE_OFFLINE_FALLBACK=true` with no cloud API key), starts the
 *   lightweight zero-disk Eve v1 HTTP/NDJSON fallback server in <30 ms.
 * - When a cloud LLM key is configured (`mode === "cloud"`) or local Model Guard mode is active (`mode === "local"`),
 *   loads the compiled Eve Nitro bundle (`.output/server/index.mjs`) via `globalThis.__srvxLoader__` and enriches
 *   `/eve/v1/health` with `mode` so monitoring stays green in every mode.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const appDir = __dirname;
const rawPort = (process.env.PORT || '').trim();
const port = rawPort ? (/^\d+$/.test(rawPort) ? Number(rawPort) : rawPort) : 4010;
const host = (process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';

function listenServer(server, label) {
  const onListening = () => {
    const addr = server.address();
    const bound = typeof addr === 'string' ? addr : addr ? `${addr.address}:${addr.port}` : `${host}:${port}`;
    console.log(`[netbench-eve] listening on ${bound} [${label}]`);
  };
  if (typeof port === 'number') {
    server.listen(port, host, onListening);
  } else {
    server.listen(port, onListening);
  }
}

function sendHealthResponse(req, res, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(200, {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,HEAD,POST,OPTIONS',
    'access-control-allow-headers': req.headers['access-control-request-headers'] || 'content-type,authorization',
    'access-control-expose-headers': '*',
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  if ((req.method || 'GET').toUpperCase() === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
}

async function start() {
  const fallbackMod = await import(pathToFileURL(path.join(appDir, 'agent', 'lib', 'offline-fallback.mjs')).href);
  const config = fallbackMod.resolveRuntimeConfig(process.env);

  if (config.mode === 'offline-fallback') {
    const { createOfflineEveServer } = await import(pathToFileURL(path.join(appDir, 'offline-server.mjs')).href);
    const server = createOfflineEveServer({ mode: 'offline-fallback' });
    listenServer(server, 'mode=offline-fallback');
    return;
  }

  const nitroEntry = path.join(appDir, '.output', 'server', 'index.mjs');
  if (!fs.existsSync(nitroEntry)) {
    throw new Error(`Missing built Eve server at ${nitroEntry}. Run "npm run build:eve" before starting.`);
  }

  // Match `eve start` cwd so local workflow storage stays inside apps/eve-agent/.eve/.
  process.chdir(appDir);

  let nitroServer = null;
  globalThis.__srvxLoader__ = ({ server }) => {
    nitroServer = server;
  };

  await import(pathToFileURL(nitroEntry).href);

  if (!nitroServer || typeof nitroServer.node?.handler !== 'function') {
    throw new Error('Compiled Eve Nitro server did not register a Node HTTP handler via __srvxLoader__.');
  }

  const nodeHandler = nitroServer.node.handler;
  const fetchHandler = nitroServer.fetch;
  let cachedWorkflowId;

  const httpServer = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;

    if ((method === 'GET' || method === 'HEAD') && (pathname === '/eve/v1/health' || pathname === '/health')) {
      if (cachedWorkflowId === undefined && typeof fetchHandler === 'function') {
        try {
          const probe = await fetchHandler(new Request('http://localhost/eve/v1/health'));
          const data = await probe.json().catch(() => null);
          cachedWorkflowId = typeof data?.workflowId === 'string' ? data.workflowId : null;
        } catch {
          cachedWorkflowId = null;
        }
      }
      sendHealthResponse(req, res, {
        ok: true,
        status: 'ready',
        mode: config.mode,
        ...(cachedWorkflowId ? { workflowId: cachedWorkflowId } : {}),
      });
      return;
    }

    nodeHandler(req, res);
  });

  listenServer(httpServer, `mode=${config.mode}${config.provider ? ` provider=${config.provider}` : ''}`);
}

start().catch((err) => {
  console.error('[netbench-eve] Failed to start:', err);
  process.exitCode = 1;
});
