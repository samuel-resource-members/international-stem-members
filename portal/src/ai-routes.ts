import {HTTPException} from 'hono/http-exception';
import type {Context, Hono} from 'hono';
import {z} from 'zod';
import type {Bindings} from './index';
import {readJson} from './http';
import {rateLimit} from './membership';
import {loadCatalogue, selectFiles, hasSelection, publicFile, courseView, paperView, type Catalogue, type LibraryFile, type Selection} from './catalogue';
import {authenticateKey, bearerToken, createKey, keyRateLimit, listKeys, logEvent, publicKey, refundBytes, reserveBytes, revokeKey, usageBytes} from './access-keys';
import {ZipError, arrayBuffer, describeMember, extractMember, memoryRange, sha256Hex, storeZip} from './zip-member';

type AiContext = Context<Bindings>;

const DAILY_DEFAULT = 512 * 1024 * 1024;
const BUNDLE_DEFAULT = 16 * 1024 * 1024;
const RATE_DEFAULT = 60;
const FILE_MAX = 16 * 1024 * 1024;

function bounded(value: string | undefined, fallback: number, max: number): number {
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

export function fixtureMode(env: {AI_FIXTURES?: string; APP_URL: string}): boolean {
  return env.AI_FIXTURES === '1' && /^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(new URL(env.APP_URL).origin);
}

function limits(env: Bindings['Bindings']) {
  return {
    daily: bounded(env.MEMBER_DAILY_BYTE_CAP, DAILY_DEFAULT, 2 * 1024 * 1024 * 1024),
    bundle: bounded(env.MEMBER_BUNDLE_BYTE_CAP, BUNDLE_DEFAULT, 32 * 1024 * 1024),
    rate: bounded(env.MEMBER_RATE_PER_MINUTE, RATE_DEFAULT, 300),
  };
}

function selectionOf(c: {req: {queries: (name: string) => string[] | undefined}}): Selection {
  const many = (name: string) => (c.req.queries(name) || []).map(value => value.trim()).filter(Boolean);
  return {courses: many('course'), years: many('year'), papers: many('paper'), questions: many('question'), paths: many('path'), names: many('name')};
}

function deliveryTargets(files: LibraryFile[]): LibraryFile[] {
  const seen = new Set<string>();
  return files.filter(file => {
    const key = file.kind === 'package' ? `package\0${file.asset}` : `member\0${file.asset}\0${file.member || file.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function deliveryBytes(catalogue: Catalogue, files: LibraryFile[]): number {
  return deliveryTargets(files).reduce((sum, file) => sum + (file.kind === 'package' ? (catalogue.assets.find(asset => asset.name === file.asset)?.bytes ?? 0) : (file.bytes ?? 0)), 0);
}

async function catalogueOr503(env: Bindings['Bindings']): Promise<Catalogue> {
  try {
    return await loadCatalogue(env.ASSETS);
  } catch (error) {
    logEvent('catalogue_unavailable', {reason: error instanceof Error ? error.name : 'error'});
    throw new HTTPException(503, {message: 'CATALOGUE_UNAVAILABLE'});
  }
}

function planBody(catalogue: Catalogue, files: LibraryFile[], daily: number, remaining: number, bundle: number) {
  const listed = files.slice(0, 200).map(file => publicFile(catalogue, file));
  const knownBytes = deliveryBytes(catalogue, files);
  return {
    dryRun: true,
    fileCount: files.length,
    knownBytes,
    unknownFileCount: files.filter(file => file.kind === 'member' && file.bytes == null).length,
    filesTruncated: files.length > listed.length,
    files: listed,
    dailyLimit: daily,
    dailyRemaining: remaining,
    bundleLimit: bundle,
  };
}

function downloadName(path: string): string {
  const base = path.split('/').pop() || 'file';
  return base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 180) || 'file';
}

function bytesResponse(data: Uint8Array, name: string, digest: string, remaining: number, type: string) {
  return new Response(arrayBuffer(data), {headers: {
    'Content-Type': type,
    'Content-Length': String(data.byteLength),
    'Content-Disposition': `attachment; filename="${downloadName(name)}"`,
    'X-Content-SHA256': digest,
    'X-Quota-Remaining-Bytes': String(remaining),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow',
  }});
}

async function fixtureZip(env: Bindings['Bindings']) {
  const response = await env.ASSETS.fetch(new Request('https://assets.local/ai-fixture.zip'));
  if (!response.ok) throw new HTTPException(503, {message: 'CATALOGUE_UNAVAILABLE'});
  const data = new Uint8Array(await response.arrayBuffer());
  return {size: data.byteLength, read: memoryRange(data)};
}

async function memberBytes(env: Bindings['Bindings'], catalogue: Catalogue, file: LibraryFile): Promise<{data: Uint8Array; sha256: string}> {
  const asset = catalogue.assets.find(item => item.name === file.asset);
  if (!asset || !file.member) throw new HTTPException(404, {message: 'FILE_UNAVAILABLE'});
  try {
    if (fixtureMode(env)) {
      const source = await fixtureZip(env);
      return await extractMember(source.size, source.read, file.member, {bytes: file.bytes, sha256: file.sha256}, FILE_MAX);
    }
    const response = await env.RESOURCES.fetch(new Request(`https://resource.internal/member/${asset.id}?path=${encodeURIComponent(file.member)}`, {headers: {
      'X-Expected-Bytes': file.bytes == null ? '' : String(file.bytes),
      'X-Expected-Sha256': file.sha256 || '',
    }}));
    if (!response.ok) throw new HTTPException(response.status === 413 ? 413 : response.status === 404 ? 404 : 502, {message: response.status === 413 ? 'FILE_TOO_LARGE' : 'FILE_UNAVAILABLE'});
    const data = new Uint8Array(await response.arrayBuffer());
    const digest = await sha256Hex(data);
    if ((file.bytes != null && data.byteLength !== file.bytes) || (file.sha256 && digest !== file.sha256) || data.byteLength > FILE_MAX) throw new HTTPException(502, {message: 'FILE_UNAVAILABLE'});
    return {data, sha256: digest};
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (error instanceof ZipError && error.code === 'NOT_FOUND') throw new HTTPException(404, {message: 'FILE_UNAVAILABLE'});
    if (error instanceof ZipError && error.code === 'TOO_LARGE') throw new HTTPException(413, {message: 'FILE_TOO_LARGE'});
    logEvent('member_extract_failed', {code: error instanceof ZipError ? error.code : 'error'});
    throw new HTTPException(502, {message: 'FILE_UNAVAILABLE'});
  }
}

async function memberSize(env: Bindings['Bindings'], catalogue: Catalogue, file: LibraryFile): Promise<number> {
  if (file.kind === 'package') {
    const asset = catalogue.assets.find(item => item.name === file.asset);
    if (!asset) throw new HTTPException(404, {message: 'FILE_UNAVAILABLE'});
    return asset.bytes;
  }
  if (file.bytes != null) return file.bytes;
  const asset = catalogue.assets.find(item => item.name === file.asset);
  if (!asset || !file.member) throw new HTTPException(404, {message: 'FILE_UNAVAILABLE'});
  try {
    if (fixtureMode(env)) {
      const source = await fixtureZip(env);
      return (await describeMember(source.size, source.read, file.member)).uncompressedSize;
    }
    const response = await env.RESOURCES.fetch(`https://resource.internal/member/${asset.id}?meta=1&path=${encodeURIComponent(file.member)}`);
    if (!response.ok) throw new HTTPException(404, {message: 'FILE_UNAVAILABLE'});
    const body = await response.json() as {bytes?: unknown};
    if (typeof body.bytes !== 'number' || !Number.isSafeInteger(body.bytes) || body.bytes < 0 || body.bytes > FILE_MAX) throw new HTTPException(413, {message: 'FILE_TOO_LARGE'});
    return body.bytes;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(404, {message: 'FILE_UNAVAILABLE'});
  }
}

async function requireKey(c: AiContext) {
  const secret = bearerToken(c.req.header('Authorization'));
  if (!secret) {
    if (!await rateLimit(c.env, c.req.raw)) return c.json({error: 'TOO_MANY_ATTEMPTS'}, 429);
    return c.json({error: 'ACCESS_KEY_REQUIRED'}, 401);
  }
  const key = await authenticateKey(c.env.DB, secret);
  if (!key) {
    logEvent('access_key_rejected');
    if (!await rateLimit(c.env, c.req.raw)) return c.json({error: 'TOO_MANY_ATTEMPTS'}, 429);
    return c.json({error: 'ACCESS_KEY_REJECTED'}, 401);
  }
  if (key.status !== 'active') return c.json({error: 'ACCOUNT_SUSPENDED'}, 403);
  if (!await keyRateLimit(c.env.DB, key.id, limits(c.env).rate)) return c.json({error: 'TOO_MANY_ATTEMPTS'}, 429);
  return key;
}

const labelSchema = z.object({label: z.string().max(100).regex(/^[^\r\n\u0000]*$/).default('')}).strict();

function cleanLabel(label: string): string {
  if (label.toLowerCase().includes('smk_')) throw new HTTPException(400, {message: 'INVALID_INPUT'});
  return label;
}

export function registerAiRoutes(app: Hono<Bindings>) {
  app.get('/robots.txt', c => c.text('User-agent: *\nDisallow: /\n'));
  const authorize = async (c: AiContext, next: () => Promise<void>) => {
    const key = await requireKey(c);
    if (key instanceof Response) return key;
    c.set('accessKeyId', key.id);
    await next();
  };
  app.use('/api/v1', authorize);
  app.use('/api/v1/*', authorize);
  app.get('/api/v1', async c => {
    const envLimits = limits(c.env);
    const keyId = c.get('accessKeyId');
    const used = await usageBytes(c.env.DB, keyId);
    return c.json({
      authorization: 'Authorization: Bearer <member key>',
      keyInUrl: false,
      dryRun: '/api/v1/plan?course=<course>&year=<year>',
      dailyLimit: envLimits.daily,
      dailyRemaining: Math.max(0, envLimits.daily - used),
      bundleLimit: envLimits.bundle,
      endpoints: ['/api/v1/courses', '/api/v1/courses/:courseId', '/api/v1/courses/:courseId/years/:year', '/api/v1/files', '/api/v1/plan', '/api/v1/content', '/api/v1/download'],
    });
  });
  app.get('/api/v1/courses', async c => c.json({courses: courseView(await catalogueOr503(c.env))}));
  app.get('/api/v1/courses/:courseId', async c => {
    const catalogue = await catalogueOr503(c.env);
    const course = courseView(catalogue).find(item => item.courseId.toLowerCase() === c.req.param('courseId').toLowerCase());
    if (!course) return c.json({error: 'COURSE_UNAVAILABLE'}, 404);
    return c.json({...course, papers: paperView(catalogue, course.courseId)});
  });
  app.get('/api/v1/courses/:courseId/years/:year', async c => {
    const catalogue = await catalogueOr503(c.env);
    const courseId = c.req.param('courseId');
    const year = c.req.param('year');
    if (!/^\d{4}$/.test(year)) return c.json({error: 'INVALID_INPUT'}, 400);
    const papers = paperView(catalogue, courseId, year);
    if (!papers.length) return c.json({error: 'COURSE_UNAVAILABLE'}, 404);
    return c.json({courseId, year, papers});
  });
  app.get('/api/v1/files', async c => {
    const selected = selectionOf(c);
    if (!hasSelection(selected)) return c.json({error: 'SELECTION_REQUIRED'}, 400);
    const catalogue = await catalogueOr503(c.env);
    const files = selectFiles(catalogue, selected);
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') || 50) || 50));
    const cursor = Number(c.req.query('cursor') || 0);
    if (!Number.isInteger(limit) || !Number.isInteger(cursor) || cursor < 0) return c.json({error: 'INVALID_INPUT'}, 400);
    const page = files.slice(cursor, cursor + limit).map(file => publicFile(catalogue, file));
    return c.json({total: files.length, deliveryCount: deliveryTargets(files).length, deliveryBytes: deliveryBytes(catalogue, files), nextCursor: cursor + limit < files.length ? String(cursor + limit) : null, files: page});
  });
  app.get('/api/v1/plan', async c => {
    const selected = selectionOf(c);
    if (!hasSelection(selected)) return c.json({error: 'SELECTION_REQUIRED'}, 400);
    const catalogue = await catalogueOr503(c.env);
    const files = deliveryTargets(selectFiles(catalogue, selected));
    const envLimits = limits(c.env);
    const used = await usageBytes(c.env.DB, c.get('accessKeyId'));
    return c.json(planBody(catalogue, files, envLimits.daily, Math.max(0, envLimits.daily - used), envLimits.bundle));
  });
  app.get('/api/v1/content', c => sendSelection(c, true));
  app.get('/api/v1/download', async c => {
    if (['1', 'true', 'yes'].includes((c.req.query('dry_run') || '').toLowerCase())) {
      const selected = selectionOf(c);
      if (!hasSelection(selected)) return c.json({error: 'SELECTION_REQUIRED'}, 400);
      const catalogue = await catalogueOr503(c.env);
      const files = deliveryTargets(selectFiles(catalogue, selected));
      const envLimits = limits(c.env);
      const used = await usageBytes(c.env.DB, c.get('accessKeyId'));
      return c.json(planBody(catalogue, files, envLimits.daily, Math.max(0, envLimits.daily - used), envLimits.bundle));
    }
    return sendSelection(c, false);
  });
}

async function sendSelection(c: AiContext, single: boolean) {
  const selected = selectionOf(c);
  const exactAsset = (c.req.query('asset') || '').trim();
  if (exactAsset) selected.names = [exactAsset];
  if (!hasSelection(selected)) return c.json({error: 'SELECTION_REQUIRED'}, 400);
  const catalogue = await catalogueOr503(c.env);
  let files = selectFiles(catalogue, selected);
  if (exactAsset) files = files.filter(file => file.asset.toLowerCase() === exactAsset.toLowerCase());
  if (single && selected.questions.length === 1 && !selected.paths.length && !exactAsset) {
    const members = files.filter(file => file.kind === 'member');
    if (!members.length && files.some(file => file.kind === 'package')) return c.json({error: 'WHOLE_PACKAGE', files: files.map(file => publicFile(catalogue, file))}, 409);
    if (members.length !== 1) return c.json({error: members.length ? 'MULTIPLE_FILES' : 'FILE_UNAVAILABLE', files: files.map(file => publicFile(catalogue, file))}, members.length ? 409 : 404);
    files = members;
  }
  if (!files.length) return c.json({error: 'FILE_UNAVAILABLE'}, 404);
  const envLimits = limits(c.env);
  if (!(single && selected.questions.length === 1 && !selected.paths.length && !exactAsset)) files = deliveryTargets(files);
  if (!single && files.length > 1) {
    const expandable = files.every(file => file.kind === 'member' && file.member && file.bytes != null);
    const total = files.reduce((sum, file) => sum + (file.bytes ?? 0), 0);
    if (!expandable || files.length > 40 || total > envLimits.bundle) {
      const used = await usageBytes(c.env.DB, c.get('accessKeyId'));
      return c.json({error: 'BUNDLE_TOO_LARGE', plan: planBody(catalogue, files, envLimits.daily, Math.max(0, envLimits.daily - used), envLimits.bundle)}, 413);
    }
  }
  if (files.length > 1) return sendBundle(c, catalogue, files, envLimits.daily);
  return sendOne(c, catalogue, files[0], envLimits.daily);
}

async function sendOne(c: AiContext, catalogue: Catalogue, file: LibraryFile, daily: number) {
  const keyId = c.get('accessKeyId');
  let size = 0;
  try {
    size = await memberSize(c.env, catalogue, file);
  } catch (error) {
    if (error instanceof HTTPException) return c.json({error: error.message}, error.status);
    throw error;
  }
  const reserved = await reserveBytes(c.env.DB, keyId, size, daily);
  if (!reserved.ok) return c.json({error: 'QUOTA_EXCEEDED', dailyRemaining: reserved.remaining, bytes: size}, 429);
  try {
    if (file.kind === 'package') return await sendPackage(c.env, catalogue, file, reserved.remaining);
    const extracted = await memberBytes(c.env, catalogue, file);
    if (extracted.data.byteLength !== size) throw new HTTPException(502, {message: 'FILE_UNAVAILABLE'});
    const type = file.path.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
    return bytesResponse(extracted.data, file.member || file.path, extracted.sha256, reserved.remaining, type);
  } catch (error) {
    await refundBytes(c.env.DB, keyId, size);
    if (error instanceof HTTPException) return c.json({error: error.message}, error.status);
    logEvent('download_failed');
    return c.json({error: 'FILE_UNAVAILABLE'}, 502);
  }
}

async function sendBundle(c: AiContext, catalogue: Catalogue, files: LibraryFile[], daily: number) {
  const keyId = c.get('accessKeyId');
  const total = files.reduce((sum, file) => sum + (file.bytes ?? 0), 0);
  const reserved = await reserveBytes(c.env.DB, keyId, total, daily);
  if (!reserved.ok) return c.json({error: 'QUOTA_EXCEEDED', dailyRemaining: reserved.remaining, bytes: total}, 429);
  try {
    const entries = [];
    for (const file of files) {
      const extracted = await memberBytes(c.env, catalogue, file);
      entries.push({name: file.path, data: extracted.data});
    }
    const archive = storeZip(entries);
    const digest = await sha256Hex(archive);
    return bytesResponse(archive, 'member-files.zip', digest, reserved.remaining, 'application/zip');
  } catch (error) {
    await refundBytes(c.env.DB, keyId, total);
    if (error instanceof HTTPException) return c.json({error: error.message}, error.status);
    logEvent('bundle_failed');
    return c.json({error: 'FILE_UNAVAILABLE'}, 502);
  }
}

async function sendPackage(env: Bindings['Bindings'], catalogue: Catalogue, file: LibraryFile, remaining: number) {
  const asset = catalogue.assets.find(item => item.name === file.asset);
  if (!asset) throw new HTTPException(404, {message: 'FILE_UNAVAILABLE'});
  const response = fixtureMode(env)
    ? await env.ASSETS.fetch(new Request('https://assets.local/ai-fixture.zip'))
    : await env.RESOURCES.fetch(new Request(`https://resource.internal/download/${asset.id}`));
  if (!response.ok || !response.body) throw new HTTPException(502, {message: 'RESOURCE_SERVICE_UNAVAILABLE'});
  const headers = new Headers(response.headers);
  headers.set('Content-Disposition', `attachment; filename="${downloadName(asset.name)}"`);
  headers.set('X-Content-SHA256', asset.sha256);
  headers.set('X-Content-SHA256-Source', 'catalogue');
  headers.set('X-Quota-Remaining-Bytes', String(remaining));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  return new Response(response.body, {status: response.status, headers});
}

export function registerOwnedKeyRoutes(app: Hono<Bindings>) {
  app.get('/api/keys', async c => c.json({keys: (await listKeys(c.env.DB, c.get('identity').user.id)).map(publicKey)}));
  app.post('/api/keys', async c => {
    const input = await readJson(c.req.raw, labelSchema);
    const created = await createKey(c.env.DB, c.get('identity').user.id, cleanLabel(input.label));
    if (!created) return c.json({error: 'KEY_LIMIT'}, 409);
    return c.json({key: publicKey(created.record), secret: created.secret});
  });
  app.post('/api/keys/:id/revoke', async c => {
    await readJson(c.req.raw, z.object({}).strict());
    return await revokeKey(c.env.DB, c.req.param('id'), c.get('identity').user.id) ? c.json({ok: true}) : c.json({error: 'KEY_UNAVAILABLE'}, 409);
  });
}

export function registerAdminKeyRoutes(app: Hono<Bindings>) {
  app.get('/api/admin/members/:id/keys', async c => {
    const member = await c.env.DB.prepare("SELECT user_id FROM memberships WHERE user_id=?").bind(c.req.param('id')).first();
    if (!member) return c.json({error: 'MEMBER_UNAVAILABLE'}, 404);
    return c.json({keys: (await listKeys(c.env.DB, c.req.param('id'))).map(publicKey)});
  });
  app.post('/api/admin/members/:id/keys', async c => {
    const input = await readJson(c.req.raw, labelSchema);
    const member = await c.env.DB.prepare("SELECT status FROM memberships WHERE user_id=? AND role='member'").bind(c.req.param('id')).first<{status: string}>();
    if (!member) return c.json({error: 'MEMBER_UNAVAILABLE'}, 404);
    if (member.status !== 'active') return c.json({error: 'ACCOUNT_SUSPENDED'}, 403);
    const created = await createKey(c.env.DB, c.req.param('id'), cleanLabel(input.label));
    if (!created) return c.json({error: 'KEY_LIMIT'}, 409);
    return c.json({key: publicKey(created.record), secret: created.secret});
  });
  app.post('/api/admin/keys/:id/revoke', async c => {
    await readJson(c.req.raw, z.object({}).strict());
    return await revokeKey(c.env.DB, c.req.param('id')) ? c.json({ok: true}) : c.json({error: 'KEY_UNAVAILABLE'}, 409);
  });
}
