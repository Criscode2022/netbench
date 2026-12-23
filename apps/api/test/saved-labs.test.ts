import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { labById } from '@netbench/engine';
import { createApp } from '../src/create-app.ts';
import { getPool, setPool, type Queryable } from '../src/db.ts';
import { resetMemory } from '../src/store.ts';
import { MemoryPool } from './fake-pool.ts';

const BUILTIN = 'lab-1-first-ipv4-ping';
const lab = (id: string, name: string) => ({ schemaVersion: 1, id, name, devices: [], links: [], checks: [] });

/** With and without a database: the in-process maps must keep the accounts apart too. */
describe.each([
  ['Postgres', () => new MemoryPool() as Queryable | null],
  ['memory only', () => null],
])('saved labs of two accounts (%s)', (_name, makePool) => {
  const prev = getPool();
  let app: INestApplication;
  let server: ReturnType<INestApplication['getHttpServer']>;
  let pool: Queryable | null;
  let ana: string;
  let ben: string;

  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const put = (token: string, id: string, name: string) => request(server).put(`/api/labs/${id}`).set(as(token)).send(lab(id, name));
  const nameOf = async (token: string, id: string) => (await request(server).get(`/api/labs/${id}`).set(as(token)).expect(200)).body.name as string;
  /** The next read must come from the database, as after a restart. */
  const restart = () => {
    if (pool) resetMemory();
  };
  const signUp = async (email: string) => (await request(server).post('/api/auth/register').send({ email, password: 'correct-horse' }).expect(201)).body.token as string;

  beforeAll(async () => {
    app = await createApp();
    await app.listen(0);
    server = app.getHttpServer();
  });

  beforeEach(async () => {
    pool = makePool();
    setPool(pool);
    resetMemory();
    ana = await signUp('ana@netbench.test');
    ben = await signUp('ben@netbench.test');
  });

  afterAll(async () => {
    resetMemory();
    setPool(prev);
    await app.close();
  });

  it('each keeps their own copy of the same built-in lab', async () => {
    await put(ana, BUILTIN, 'Ana copy').expect(200);
    await put(ben, BUILTIN, 'Ben copy').expect(200);
    for (const flush of [() => undefined, restart]) {
      flush();
      expect(await nameOf(ana, BUILTIN)).toBe('Ana copy');
      flush();
      expect(await nameOf(ben, BUILTIN)).toBe('Ben copy');
    }
    for (const [token, name] of [[ana, 'Ana copy'], [ben, 'Ben copy']]) {
      const { labs } = (await request(server).get('/api/labs').set(as(token)).expect(200)).body;
      expect(labs).toHaveLength(1);
      expect(labs[0]).toMatchObject({ id: BUILTIN, name, json: { id: BUILTIN } });
    }
  });

  it('a second save updates the copy instead of adding one', async () => {
    await put(ana, BUILTIN, 'First').expect(200);
    restart();
    await put(ana, BUILTIN, 'Second').expect(200);
    restart();
    const { labs } = (await request(server).get('/api/labs').set(as(ana)).expect(200)).body;
    expect(labs.map((l: { name: string }) => l.name)).toEqual(['Second']);
  });

  it('guests, and accounts without a copy, get the built-in version', async () => {
    await put(ana, BUILTIN, 'Ana copy').expect(200);
    const guest = (await request(server).post('/api/auth/guest').send({}).expect(201)).body.token as string;
    const builtin = labById(BUILTIN)!.name;
    const anonymous = (await request(server).get(`/api/labs/${BUILTIN}`).expect(200)).body;
    expect(anonymous).toMatchObject({ name: builtin, userId: null });
    expect(await nameOf(guest, BUILTIN)).toBe(builtin);
    expect(await nameOf(ben, BUILTIN)).toBe(builtin);
  });

  it('a custom lab cannot be read, taken over, opened or deleted by anyone else', async () => {
    await put(ana, 'nb-private', 'Ana private').expect(200);
    await request(server).get('/api/labs/nb-private').expect(404);
    await request(server).get('/api/labs/nb-private').set(as(ben)).expect(404);
    await request(server).delete('/api/labs/nb-private').set(as(ben)).expect(404);

    // An id the account does not own opens the default lab, as an unknown id always has.
    const opened = await request(server).post('/api/sessions').set(as(ben)).send({ labId: 'nb-private' }).expect(201);
    expect(opened.body.state.name).not.toBe('Ana private');
    const own = await request(server).post('/api/sessions').set(as(ana)).send({ labId: 'nb-private' }).expect(201);
    expect(own.body.state.name).toBe('Ana private');

    await request(server).post('/api/labs').set(as(ben)).send(lab('nb-private', 'Ben same id')).expect(201);
    restart();
    expect(await nameOf(ana, 'nb-private')).toBe('Ana private');
    await request(server).delete('/api/labs/nb-private').set(as(ben)).expect(200);
    restart();
    expect(await nameOf(ana, 'nb-private')).toBe('Ana private');
  });

  it("autosaving a session writes to the caller's own copy", async () => {
    const save = async (token: string, hostname: string) => {
      const { sessionId, state } = (await request(server).post('/api/sessions').set(as(token)).send({ labId: BUILTIN }).expect(201)).body;
      await request(server).post(`/api/sessions/${sessionId}/edit`).send({ move: [{ id: state.devices[0].id, x: hostname === 'ana' ? 11 : 22, y: 5 }] }).expect(201);
      await request(server).post(`/api/sessions/${sessionId}/save`).set(as(token)).send({}).expect(201);
    };
    await save(ana, 'ana');
    await save(ben, 'ben');
    restart();
    const x = async (token: string) => (await request(server).get(`/api/labs/${BUILTIN}`).set(as(token)).expect(200)).body.json.devices[0].x;
    expect(await x(ana)).toBe(11);
    expect(await x(ben)).toBe(22);
  });

  it('after a delete the built-in version is back', async () => {
    await put(ana, BUILTIN, 'Ana copy').expect(200);
    restart();
    await request(server).delete(`/api/labs/${BUILTIN}`).set(as(ana)).expect(200);
    restart();
    expect(await nameOf(ana, BUILTIN)).toBe(labById(BUILTIN)!.name);
  });
});
