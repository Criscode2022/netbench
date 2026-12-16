import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import type { INestApplication } from '@nestjs/common';
import { WebSocketServer, type WebSocket } from 'ws';
import { SimService } from './sim.service.ts';
import { RateLimitFilter } from './rate-limit.filter.ts';
import type { NextFunction, Request, Response } from 'express';

/** The deployed web app, plus the Angular dev server and any other local port. */
export const ALLOWED_ORIGINS: (string | RegExp)[] = [
  'https://netbench.cristiancode.dev',
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
];

export async function createApp(): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
  // Auth is a Bearer token, never a cookie, so no credentials. Other origins get no CORS headers at all.
  // maxAge: the browser keeps the preflight for 10 minutes, so polling the state is one request, not two.
  app.enableCors({ origin: ALLOWED_ORIGINS, exposedHeaders: ['Retry-After'], maxAge: 600 });
  app.use(securityHeaders);
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new RateLimitFilter());
  return app;
}

/** The API serves JSON only: nothing may frame it, sniff it, or receive its URL as a referrer. */
function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
}

export function attachWs(app: INestApplication): WebSocketServer {
  const server = app.getHttpServer() as import('node:http').Server;
  const wss = new WebSocketServer({ server, path: '/ws' });
  const sim = app.get(SimService);
  wss.on('connection', (ws: WebSocket, req) => {
    const url = new URL(req.url ?? '', 'http://localhost');
    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId || !sim.sessions.has(sessionId)) {
      ws.close(4404, 'session not found');
      return;
    }
    const s = sim.get(sessionId);
    const sendState = () => {
      if (ws.readyState === ws.OPEN) {
        const state = s.engine.getState();
        ws.send(JSON.stringify({ type: 'state', state, packets: state.packets }));
      }
    };
    sendState();
    const timer = setInterval(sendState, 1000);
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data)) as { type?: string; deviceId?: string; line?: string };
        if (msg.type === 'cancel') {
          s.engine.cancel();
          const d = msg.deviceId ? s.engine.find(msg.deviceId) : [...s.engine.devices.values()][0];
          const state = s.engine.getState();
          ws.send(JSON.stringify({ type: 'cli', output: '^C', prompt: d ? s.engine.prompt(d) : '# ', events: [], state }));
          return;
        }
        if (msg.type === 'cli' && msg.deviceId && msg.line !== undefined) {
          sim.rateLimit(s);
          const r = s.engine.exec(msg.deviceId, msg.line);
          const state = s.engine.getState();
          ws.send(JSON.stringify({ type: 'cli', ...r, state, packets: r.events }));
          if (r.events.length) {
            ws.send(JSON.stringify({ type: 'packets', packets: r.events, state }));
          }
        }
      } catch (e) {
        ws.send(JSON.stringify({ type: 'error', error: e instanceof Error ? e.message : String(e) }));
      }
    });
    ws.on('close', () => clearInterval(timer));
  });
  return wss;
}
