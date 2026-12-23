import 'reflect-metadata';
import bcrypt from 'bcryptjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { AuthLimiter, clientAddress } from '../src/auth-limit.ts';
import { createApp } from '../src/create-app.ts';
import { getPool, setPool } from '../src/db.ts';
import { resetMemory } from '../src/store.ts';
import { MemoryPool } from './fake-pool.ts';

const CLOUDFLARE = '172.68.10.20';
const OURS = 'cristiancode.dev';
const from = (headers: Record<string, string>, remoteAddress = '127.0.0.1') =>
  clientAddress({ headers, socket: { remoteAddress } } as unknown as IncomingMessage);

describe('clientAddress', () => {
  it('is the visitor when our worker forwards the request', () => {
    expect(from({ 'x-forwarded-for': CLOUDFLARE, 'cf-worker': OURS, 'cf-connecting-ip': '203.0.113.7' })).toBe('203.0.113.7');
  });

  it('ignores CF headers sent straight to Funnel', () => {
    expect(from({ 'x-forwarded-for': '198.51.100.4', 'cf-worker': OURS, 'cf-connecting-ip': '203.0.113.7' })).toBe('198.51.100.4');
  });

  it("ignores the address another customer's worker sends", () => {
    expect(from({ 'x-forwarded-for': CLOUDFLARE, 'cf-worker': 'evil.example', 'cf-connecting-ip': '203.0.113.7' })).toBe(CLOUDFLARE);
    expect(from({ 'x-forwarded-for': CLOUDFLARE, 'cf-connecting-ip': '203.0.113.7' })).toBe(CLOUDFLARE);
  });

  it('ignores every header when the connection is not local, and a forwarded value that is no address', () => {
    expect(from({ 'x-forwarded-for': '203.0.113.7' }, '198.51.100.9')).toBe('198.51.100.9');
    expect(from({ 'x-forwarded-for': 'nonsense' })).toBe('127.0.0.1');
  });

  it('counts an IPv6 /64 as one address', () => {
    const a = from({ 'x-forwarded-for': '2001:db8:1:2::1' });
    expect(from({ 'x-forwarded-for': '2001:db8:1:2:aaaa:bbbb:cccc:dddd' })).toBe(a);
    expect(from({ 'x-forwarded-for': '2001:db8:1:3::1' })).not.toBe(a);
    expect(from({}, '::ffff:127.0.0.1')).toBe('127.0.0.1');
  });
});

describe('sign-in limits', () => {
  const prev = getPool();
  const pool = new MemoryPool();
  let app: INestApplication;
  let server: ReturnType<INestApplication['getHttpServer']>;

  const post = (path: 'login' | 'register', email: string, password: string, visitor: string, extra: Record<string, string> = {}) =>
    request(server)
      .post(`/api/auth/${path}`)
      .set({ 'X-Forwarded-For': CLOUDFLARE, 'CF-Worker': OURS, 'CF-Connecting-IP': visitor, ...extra })
      .send({ email, password });

  // A new app per test: the limiter lives in it.
  beforeEach(async () => {
    pool.users = [];
    pool.labs = [];
    setPool(pool);
    resetMemory();
    app = await createApp();
    await app.listen(0);
    server = app.getHttpServer();
  });

  afterEach(async () => {
    resetMemory();
    setPool(prev);
    await app.close();
  });

  it('stops wrong passwords after ten from one address, and only that address', async () => {
    await post('register', 'ana@netbench.test', 'correct-horse', '203.0.113.1').expect(201);
    // Sent together: the count must not wait for the slow password check.
    const tries = await Promise.all(Array.from({ length: 14 }, () => post('login', 'ana@netbench.test', 'wrong', '203.0.113.2')));
    expect(tries.filter((r) => r.status === 400)).toHaveLength(10);
    const blocked = tries.filter((r) => r.status === 429);
    expect(blocked).toHaveLength(4);
    expect(Number(blocked[0].headers['retry-after'])).toBeGreaterThan(0);

    await post('login', 'ana@netbench.test', 'correct-horse', '203.0.113.2').expect(429);
    await post('login', 'ana@netbench.test', 'correct-horse', '203.0.113.3').expect(201);
  });

  it('a new made-up address per request does not help a caller who skips Cloudflare', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await post('login', 'x@netbench.test', 'wrong', `203.0.113.${i}`, { 'X-Forwarded-For': '198.51.100.4' })).status);
    }
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it('correct sign-ins are not counted', async () => {
    await post('register', 'ana@netbench.test', 'correct-horse', '203.0.113.1').expect(201);
    for (let i = 0; i < 12; i++) await post('login', 'ana@netbench.test', 'correct-horse', '203.0.113.1').expect(201);
  });

  it('registration has its own limit', async () => {
    const tries = await Promise.all(Array.from({ length: 31 }, (_, i) => post('register', `u${i}@netbench.test`, 'correct-horse', '203.0.113.1')));
    expect(tries.filter((r) => r.status === 429)).toHaveLength(1);
    await post('login', 'u0@netbench.test', 'correct-horse', '203.0.113.1').expect(201);
  });

  it('new accounts need 8 characters; an old account with a shorter password still signs in', async () => {
    const short = await post('register', 'new@netbench.test', 'seven77', '203.0.113.1').expect(400);
    expect(short.body.message).toContain('at least 8 characters');
    expect(pool.users).toHaveLength(0);
    await post('register', 'new@netbench.test', 'eight888', '203.0.113.1').expect(201);

    pool.users.push({ id: 'old-user', email: 'old@netbench.test', password_hash: await bcrypt.hash('abc', 10), guest: false });
    await post('login', 'old@netbench.test', 'abc', '203.0.113.1').expect(201);
  });
});

describe('AuthLimiter', () => {
  afterEach(() => vi.useRealTimers());

  it('lets the address in again when the window has passed', () => {
    vi.useFakeTimers();
    const limiter = new AuthLimiter();
    for (let i = 0; i < 10; i++) limiter.take('login', 'a');
    expect(() => limiter.take('login', 'a')).toThrow(/try again in 15 min/);
    vi.advanceTimersByTime(15 * 60_000);
    expect(() => limiter.take('login', 'a')).not.toThrow();
  });
});
