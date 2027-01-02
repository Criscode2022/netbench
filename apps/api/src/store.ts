import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import type { LabJson } from '@netbench/engine';
import { ensureDb, getPool } from './db.ts';

export interface User {
  id: string;
  email: string;
  passwordHash: string | null;
  guest: boolean;
}

export interface SavedLab {
  id: string;
  userId: string;
  name: string;
  json: LabJson;
  updatedAt: string;
}

const users = new Map<string, User>();
const usersByEmail = new Map<string, User>();
const labs = new Map<string, SavedLab>();

/**
 * Primary key of an account's copy of a lab. Two accounts can both save `lab-1-first-ipv4-ping`, so the account is part
 * of the key. Rows written before 2026-12-23 have the bare lab id; `user_id` decides who owns them.
 */
function labKey(userId: string, id: string): string {
  return `${userId}:${id}`;
}

function cacheUser(user: User): User {
  users.set(user.id, user);
  usersByEmail.set(user.email, user);
  return user;
}

function cacheLab(row: SavedLab): SavedLab {
  labs.set(labKey(row.userId, row.id), row);
  return row;
}

function userFromRow(row: Record<string, unknown>): User {
  return cacheUser({
    id: String(row.id),
    email: String(row.email),
    passwordHash: (row.password_hash as string | null) ?? null,
    guest: Boolean(row.guest),
  });
}

function labFromRow(row: Record<string, unknown>): SavedLab {
  const raw = row.json;
  const json = (typeof raw === 'string' ? JSON.parse(raw) : raw) as LabJson;
  const userId = String(row.user_id);
  const key = String(row.id);
  const prefix = labKey(userId, '');
  return cacheLab({
    id: key.startsWith(prefix) ? key.slice(prefix.length) : key,
    userId,
    name: String(row.name),
    json,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? new Date().toISOString()),
  });
}

/** Drop in-process maps so subsequent reads must hit Postgres (or the test pool). */
export function resetMemory(): void {
  users.clear();
  usersByEmail.clear();
  labs.clear();
}

export async function findUser(id: string): Promise<User | undefined> {
  const hit = users.get(id);
  if (hit) return hit;
  const pool = getPool();
  if (!pool) return undefined;
  await ensureDb();
  const r = await pool.query('SELECT id, email, password_hash, guest FROM users WHERE id = $1', [id]);
  const row = r.rows[0];
  return row ? userFromRow(row) : undefined;
}

export async function findUserByEmail(email: string): Promise<User | undefined> {
  const key = email.toLowerCase();
  const hit = usersByEmail.get(key);
  if (hit) return hit;
  const pool = getPool();
  if (!pool) return undefined;
  await ensureDb();
  const r = await pool.query('SELECT id, email, password_hash, guest FROM users WHERE email = $1', [key]);
  const row = r.rows[0];
  return row ? userFromRow(row) : undefined;
}

export async function register(email: string, password: string): Promise<User> {
  const key = email.toLowerCase();
  if (await findUserByEmail(key)) throw new Error('email already registered');
  const user: User = {
    id: randomUUID(),
    email: key,
    passwordHash: await bcrypt.hash(password, 10),
    guest: false,
  };
  cacheUser(user);
  const pool = getPool();
  if (pool) {
    await ensureDb();
    await pool.query(
      'INSERT INTO users (id, email, password_hash, guest) VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO NOTHING',
      [user.id, user.email, user.passwordHash, user.guest],
    );
    const again = await pool.query('SELECT id, email, password_hash, guest FROM users WHERE email = $1', [key]);
    const row = again.rows[0];
    if (row && String(row.id) !== user.id) {
      users.delete(user.id);
      throw new Error('email already registered');
    }
  }
  return user;
}

export async function login(email: string, password: string): Promise<User> {
  const user = await findUserByEmail(email);
  if (!user?.passwordHash) throw new Error('invalid credentials');
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) throw new Error('invalid credentials');
  return user;
}

export function guestUser(): User {
  const user: User = { id: randomUUID(), email: `guest-${randomUUID().slice(0, 8)}@guest.local`, passwordHash: null, guest: true };
  users.set(user.id, user);
  return user;
}

export async function saveLab(userId: string, json: LabJson): Promise<SavedLab> {
  const id = json.id || randomUUID();
  const row: SavedLab = {
    id,
    userId,
    name: json.name,
    json: { ...json, id },
    updatedAt: new Date().toISOString(),
  };
  const pool = getPool();
  if (pool) {
    await ensureDb();
    const data = JSON.stringify(row.json);
    const old = await pool.query(
      'UPDATE labs SET name = $3, json = $4, updated_at = now() WHERE user_id = $1 AND id = $2 RETURNING id',
      [userId, id, row.name, data],
    );
    if (!old.rows.length) {
      const saved = await pool.query(
        `INSERT INTO labs (id, user_id, name, json, updated_at) VALUES ($1,$2,$3,$4,now())
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, json=EXCLUDED.json, updated_at=now()
         WHERE labs.user_id = EXCLUDED.user_id RETURNING id`,
        [labKey(userId, id), userId, row.name, data],
      );
      if (!saved.rows.length) throw new Error('lab not saved: the row belongs to another account');
    }
  }
  return cacheLab(row);
}

export async function listLabs(userId: string): Promise<SavedLab[]> {
  const pool = getPool();
  if (pool) {
    await ensureDb();
    const r = await pool.query(
      'SELECT id, user_id, name, json, updated_at FROM labs WHERE user_id = $1 ORDER BY updated_at DESC',
      [userId],
    );
    return r.rows.map((row) => labFromRow(row));
  }
  return [...labs.values()].filter((l) => l.userId === userId);
}

/** The account's own copy; another account's lab is the same as no lab. */
export async function getLab(userId: string, id: string): Promise<SavedLab | undefined> {
  const hit = labs.get(labKey(userId, id));
  if (hit) return hit;
  const pool = getPool();
  if (!pool) return undefined;
  await ensureDb();
  const r = await pool.query(
    'SELECT id, user_id, name, json, updated_at FROM labs WHERE user_id = $1 AND id IN ($2, $3) ORDER BY updated_at DESC LIMIT 1',
    [userId, id, labKey(userId, id)],
  );
  const row = r.rows[0];
  return row ? labFromRow(row) : undefined;
}

export async function deleteLab(userId: string, id: string): Promise<boolean> {
  const key = labKey(userId, id);
  const cached = labs.delete(key);
  const pool = getPool();
  if (!pool) return cached;
  await ensureDb();
  const r = await pool.query('DELETE FROM labs WHERE user_id = $1 AND id IN ($2, $3) RETURNING id', [userId, id, key]);
  return r.rows.length > 0;
}
