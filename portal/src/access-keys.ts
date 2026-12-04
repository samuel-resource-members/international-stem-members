import {arrayBuffer} from './zip-member';

export const KEY_PREFIX = 'smk_';
const ACTIVE_KEY_LIMIT = 5;

export type AccessKeyRecord = {
  id: string;
  user_id: string;
  label: string;
  prefix: string;
  created_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
};

export type AuthenticatedKey = {id: string; userId: string; status: 'active' | 'suspended'};

export function newAccessKey(): {secret: string; prefix: string} {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const secret = KEY_PREFIX + btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
  return {secret, prefix: secret.slice(0, 12)};
}

export async function hashAccessKey(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function bytesFromHex(value: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

export function timingSafeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  const subtle = crypto.subtle as SubtleCrypto & {timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean};
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(arrayBuffer(left), arrayBuffer(right));
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer (smk_[A-Za-z0-9_-]{40,80})$/.exec(header);
  return match ? match[1] : null;
}

export async function authenticateKey(db: D1Database, secret: string): Promise<AuthenticatedKey | null> {
  const digest = await hashAccessKey(secret);
  const computed = bytesFromHex(digest);
  const row = await db.prepare(`SELECT k.id,k.user_id,k.revoked_at,k.key_hash,m.status FROM access_keys k JOIN memberships m ON m.user_id=k.user_id WHERE k.key_hash=?`).bind(digest).first<{id: string; user_id: string; revoked_at: number | null; key_hash: string; status: string}>();
  const stored = bytesFromHex(row?.key_hash || '');
  const matches = computed !== null && timingSafeEqualBytes(computed, stored ?? new Uint8Array(32)) && stored !== null;
  if (!row || !matches || row.revoked_at) return null;
  if (row.status !== 'active' && row.status !== 'suspended') return null;
  await db.prepare('UPDATE access_keys SET last_used_at=? WHERE id=?').bind(Date.now(), row.id).run();
  return {id: row.id, userId: row.user_id, status: row.status};
}

export async function listKeys(db: D1Database, userId: string): Promise<AccessKeyRecord[]> {
  const result = await db.prepare('SELECT id,user_id,label,prefix,created_at,revoked_at,last_used_at FROM access_keys WHERE user_id=? ORDER BY created_at DESC LIMIT 20').bind(userId).all<AccessKeyRecord>();
  return result.results;
}

export async function createKey(db: D1Database, userId: string, label: string): Promise<{record: AccessKeyRecord; secret: string} | null> {
  const active = await db.prepare('SELECT COUNT(*) AS n FROM access_keys WHERE user_id=? AND revoked_at IS NULL').bind(userId).first<{n: number}>();
  if ((active?.n ?? 0) >= ACTIVE_KEY_LIMIT) return null;
  const issued = newAccessKey();
  const record: AccessKeyRecord = {id: crypto.randomUUID(), user_id: userId, label, prefix: issued.prefix, created_at: Date.now(), revoked_at: null, last_used_at: null};
  await db.prepare('INSERT INTO access_keys(id,user_id,label,prefix,key_hash,created_at) VALUES(?,?,?,?,?,?)').bind(record.id, userId, label, issued.prefix, await hashAccessKey(issued.secret), record.created_at).run();
  return {record, secret: issued.secret};
}

export async function revokeKey(db: D1Database, keyId: string, userId?: string): Promise<boolean> {
  const statement = userId
    ? db.prepare('UPDATE access_keys SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL').bind(Date.now(), keyId, userId)
    : db.prepare('UPDATE access_keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL').bind(Date.now(), keyId);
  const result = await statement.run();
  return result.meta.changes === 1;
}

export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export async function usageBytes(db: D1Database, keyId: string, now = Date.now()): Promise<number> {
  const row = await db.prepare('SELECT bytes FROM access_key_usage WHERE key_id=? AND day=?').bind(keyId, utcDay(now)).first<{bytes: number}>();
  return row?.bytes ?? 0;
}

export async function reserveBytes(db: D1Database, keyId: string, bytes: number, cap: number, now = Date.now()): Promise<{ok: boolean; remaining: number; used: number}> {
  const day = utcDay(now);
  const current = async () => (await db.prepare('SELECT bytes FROM access_key_usage WHERE key_id=? AND day=?').bind(keyId, day).first<{bytes: number}>())?.bytes ?? 0;
  if (!Number.isSafeInteger(bytes) || bytes < 0) return {ok: false, remaining: Math.max(0, cap - await current()), used: await current()};
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const updated = await db.prepare('UPDATE access_key_usage SET bytes=bytes+?,requests=requests+1 WHERE key_id=? AND day=? AND bytes+?<=? RETURNING bytes').bind(bytes, keyId, day, bytes, cap).first<{bytes: number}>();
    if (updated) return {ok: true, remaining: cap - updated.bytes, used: updated.bytes};
    if (bytes > cap) break;
    const inserted = await db.prepare('INSERT INTO access_key_usage(key_id,day,bytes,requests) VALUES(?,?,?,1) ON CONFLICT(key_id,day) DO NOTHING').bind(keyId, day, bytes).run();
    if (inserted.meta.changes === 1) return {ok: true, remaining: cap - bytes, used: bytes};
  }
  const used = await current();
  return {ok: false, remaining: Math.max(0, cap - used), used};
}

export async function refundBytes(db: D1Database, keyId: string, bytes: number, now = Date.now()) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
  await db.prepare('UPDATE access_key_usage SET bytes=MAX(0,bytes-?) WHERE key_id=? AND day=?').bind(bytes, keyId, utcDay(now)).run();
}

export async function keyRateLimit(db: D1Database, keyId: string, maxPerMinute: number): Promise<boolean> {
  const window = Math.floor(Date.now() / 60000);
  const row = await db.prepare('INSERT INTO request_limits(id,window,hits) VALUES(?,?,1) ON CONFLICT(id) DO UPDATE SET hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END,window=excluded.window RETURNING hits').bind('ai:' + keyId, window).first<{hits: number}>();
  return (row?.hits ?? maxPerMinute + 1) <= maxPerMinute;
}

export function publicKey(row: AccessKeyRecord) {
  return {id: row.id, prefix: row.prefix, label: row.label, createdAt: row.created_at, revokedAt: row.revoked_at, lastUsedAt: row.last_used_at};
}

export function logEvent(event: string, fields: Record<string, string | number | boolean | null> = {}) {
  console.error(JSON.stringify({event, ...fields}).replace(/smk_[A-Za-z0-9_-]+/g, 'smk_redacted'));
}
