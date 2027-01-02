import 'reflect-metadata';
import { attachWs, createApp } from './create-app.ts';
import { getPool, initDb } from './db.ts';

const rawPort = process.env.PORT?.trim();
const port: number | string = rawPort ? (/^\d+$/.test(rawPort) ? Number(rawPort) : rawPort) : 3001;
// A host that proxies to a local port (the hosting platform on the Mac) sets HOST=127.0.0.1; containers need 0.0.0.0.
const host = process.env.HOST || '0.0.0.0';

async function bootstrap() {
  const app = await createApp();
  attachWs(app);
  if (typeof port === 'number') {
    await app.listen(port, host);
  } else {
    await app.listen(port);
  }
  const bound = typeof port === 'number' ? `${host}:${port}` : port;
  console.log(
    `NetBench API listening on ${bound} (long-running Node, not a 10s serverless timeout)${getPool() ? ' [postgres]' : ' [memory store]'}`,
  );
  // Warm Neon in the background so scale-to-zero cold starts never delay listen() past LiteSpeed's 3 s window.
  void initDb().catch((err) => {
    console.error('Neon/Postgres schema init failed (will retry on first DB query):', err);
  });
}

void bootstrap();
