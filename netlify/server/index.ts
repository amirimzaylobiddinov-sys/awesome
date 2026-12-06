import { createHash, randomUUID } from 'node:crypto';
import { getDeployStore, getStore } from '@netlify/blobs';
import { getDatabase } from '@netlify/database';
import { getUser } from '@netlify/identity';
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/netlify-db';
import { documents, sessions } from '../../db/schema.ts';

export const config = { path: '/api/*' };

const database = () => drizzle({ client: getDatabase() });
let connection: ReturnType<typeof database> | undefined;
const db = () => connection ??= database();
const cacheHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const publicCollections = new Set(['cfg', 'board', 'cert']);
const clientCollections = new Set([...publicCollections, 'acc', 'chat', 'dm', 'proj', 'rep', 'team', 'tr']);
const sessionCookie = 'ave_session';
const sessionLifetime = 60 * 60 * 24 * 30;
const maxDocument = 2 * 1024 * 1024;
const acceptedFiles = /\.(png|jpe?g|webp|txt|cpp|hpp?|c|md|json|pdf)$/i;
const publicImage = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const pdfData = /^data:application\/pdf;base64,[A-Za-z0-9+/=]+$/;
const cleanImage = (value: unknown) => typeof value === 'string' && publicImage.test(value) ? value : '';
const json = (value: unknown, status = 200, more: Record<string, string> = {}) =>
  Response.json(value, { status, headers: { ...cacheHeaders, ...more } });

type Data = Record<string, any>;
type Actor = { id: string; name: string; admin: boolean; sid: string };
type Row = typeof documents.$inferSelect;
type RouteContext = { deploy?: { context?: string }; url?: URL };

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function requireThat(condition: unknown, status = 403, message = 'denied'): asserts condition {
  if (!condition) throw new HttpError(status, message);
}

const text = (value: unknown, max = 120) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w~-]{1,128}$/.test(value);
const count = (value: unknown, max = 10_000_000) => Math.max(0, Math.min(max, Math.trunc(Number(value) || 0)));
const object = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);
const now = () => new Date().toISOString();
const sessionKey = (value: string) => createHash('sha256').update(value).digest('hex');
const key = (collection: string, id: string) => and(eq(documents.collection, collection), eq(documents.id, id));
const cookie = (request: Request, name: string) => request.headers.get('cookie')?.split(';')
  .map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
const sessionHeader = (value: string, maxAge = sessionLifetime) => ({
  'Set-Cookie': `${sessionCookie}=${value}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`,
});

async function body(request: Request, limit = maxDocument) {
  const contentLength = Number(request.headers.get('content-length'));
  requireThat(!contentLength || contentLength <= limit, 413, 'file_size');
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new HttpError(413, 'file_size');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

async function jsonBody(request: Request) {
  const raw = await body(request);
  if (!raw.length) return {};
  try {
    const data: unknown = JSON.parse(raw.toString('utf8'));
    if (object(data)) return data;
  } catch {}
  throw new HttpError(400, 'invalid_body');
}

async function one(collection: string, id: string) {
  const [row] = await db().select().from(documents).where(key(collection, id)).limit(1);
  return row;
}

const list = (collection: string, owner?: string, limit = 300) => db().select().from(documents)
  .where(and(eq(documents.collection, collection), owner ? eq(documents.owner, owner) : undefined))
  .orderBy(desc(documents.updated)).limit(limit);
const contents = (rows: Row[]): Data[] => rows.map(({ id, data }) => ({ ...data, id }));

async function put(collection: string, id: string, owner: string, data: Data, previous?: Row) {
  const updated = new Date(Math.max(Date.now(), previous ? Date.parse(previous.updated) + 1 : 0)).toISOString();
  const query = previous
    ? db().update(documents).set({ data, updated }).where(and(key(collection, id), eq(documents.updated, previous.updated)))
    : db().insert(documents).values({ collection, id, owner, data, updated }).onConflictDoNothing();
  const [row] = await query.returning();
  requireThat(row, 409, 'conflict');
  return row;
}

async function identity(request: Request, context: RouteContext) {
  const raw = cookie(request, 'nf_jwt');
  if (!raw || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(raw) || raw.length > 8192) return null;
  const user = await getUser();
  if (user?.confirmedAt) return { id: user.id, name: user.name, admin: user.role === 'admin' || user.roles?.includes('admin') === true };
  const origin = context.url?.origin ?? new URL(request.url).origin;
  const response = await fetch(new URL('/.netlify/identity/user', origin), {
    headers: { Authorization: `Bearer ${raw}` }, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new HttpError(503, 'identity_unavailable');
  const info = await response.json();
  if (!validId(info.id) || !info.confirmed_at) return null;
  return { id: info.id, name: text(info.user_metadata?.full_name, 24), admin: info.role === 'admin' ||
    Array.isArray(info.app_metadata?.roles) && info.app_metadata.roles.includes('admin') };
}

async function signedIn(request: Request, context: RouteContext): Promise<Actor | null> {
  const ticket = cookie(request, sessionCookie);
  if (!validId(ticket)) return null;
  const sid = sessionKey(ticket);
  const user = await identity(request, context);
  if (!user) return null;
  const [session] = await db().select().from(sessions).where(and(eq(sessions.id, sid), eq(sessions.owner, user.id),
    isNull(sessions.revoked), gt(sessions.created, new Date(Date.now() - sessionLifetime * 1000).toISOString())));
  return session ? { ...user, name: user.name || 'Foydalanuvchi', sid } : null;
}

async function sessionRoute(request: Request, context: RouteContext) {
  if (request.method === 'DELETE') {
    const actor = await signedIn(request, context);
    if (actor) await db().update(sessions).set({ revoked: now() }).where(eq(sessions.id, actor.sid));
    return json(null, 200, sessionHeader('', 0));
  }
  let actor = await signedIn(request, context);
  let ticket = cookie(request, sessionCookie);
  if (request.method === 'POST' && !actor) {
    const user = await identity(request, context);
    requireThat(user, 401, 'auth_required');
    const { device } = await jsonBody(request);
    ticket = randomUUID();
    const sid = sessionKey(ticket);
    await db().insert(sessions).values({ id: sid, owner: user.id, device: text(device, 80) || 'Brauzer' });
    actor = { ...user, name: user.name || 'Foydalanuvchi', sid };
    await logEvent(actor.id, 'session_started', 'ok', 'Netlify Identity');
  }
  if (!actor) return json(null);
  let profile = await one('acc', actor.id);
  if (!profile && request.method === 'POST') {
    await db().insert(documents).values({ collection: 'acc', id: actor.id, owner: actor.id,
      data: { name: text(actor.name, 24), av: '', l: 1, pts: 0, ok: 0, all: 0, cr: Date.now() } }).onConflictDoNothing();
    profile = await one('acc', actor.id);
  }
  if (!profile) return json(null);
  await db().update(sessions).set({ seen: now() }).where(eq(sessions.id, actor.sid));
  const { name, av, l, pts, ok, all, bio } = profile.data;
  return json({ id: actor.id, name, av, l, pts, ok, all, bio, admin: actor.admin, sid: actor.sid }, 200,
    request.method === 'POST' ? sessionHeader(ticket) : {});
}

const projectMember = (row: Row, actor: Actor) => Array.isArray(row.data.collabs) && row.data.collabs.includes(actor.id);
const mayReadProject = (row: Row, actor: Actor | null) => row.data.vis === 'public' || !!actor &&
  (actor.admin || row.owner === actor.id || projectMember(row, actor));
const projectView = (data: Data, actor: Actor | null) => {
  const { stars_by, ...visible } = data;
  return { ...visible, stars: stars_by?.length ?? 0, starred: Boolean(actor && stars_by?.includes(actor.id)) };
};

async function canReadThread(thread: unknown, actor: Actor) {
  if (typeof thread !== 'string') return false;
  if (thread.startsWith('T')) {
    const team = await one('team', thread.slice(1));
    return Array.isArray(team?.data.m) && team.data.m.includes(actor.id);
  }
  const users = thread.split('~');
  return users.length === 2 && users.every(validId) && users.includes(actor.id);
}

async function readDocs(url: URL, actor: Actor | null) {
  const getEq = (name: string) => (url.searchParams.get(name) || '').replace(/^eq\./, '');
  const collection = getEq('coll'), id = getEq('id');
  requireThat(clientCollections.has(collection), 404, 'not_found');
  requireThat(!id || validId(id), 400, 'invalid_id');
  if (!publicCollections.has(collection) && collection !== 'proj' && !actor) return [];
  if (collection === 'rep' && !actor?.admin) return [];
  if (collection === 'acc' && !actor?.admin && id !== actor?.id) return [];
  const base = [eq(documents.collection, collection)];
  if (id) base.push(eq(documents.id, id));
  if (collection === 'proj' && !actor?.admin) {
    const published = sql`${documents.data}->>'vis' = 'public'`;
    base.push(actor ? or(published, eq(documents.owner, actor.id), sql`(${documents.data}->'collabs') ? ${actor.id}`)! : published);
  }
  if (collection === 'dm' && actor) {
    const teams = await db().select({ id: documents.id }).from(documents).where(and(eq(documents.collection, 'team'),
      sql`(${documents.data}->'m') ? ${actor.id}`));
    base.push(or(sql`${actor.id} = ANY(string_to_array(${documents.data}->>'th', '~'))`,
      ...teams.map((team) => sql`${documents.data}->>'th' = ${`T${team.id}`}`))!);
  }
  if (collection === 'team' && !actor) return [];
  const limit = Math.min(Math.max(Math.trunc(Number(url.searchParams.get('limit'))) || 300, 1), 300);
  const rows = await db().select().from(documents).where(and(...base)).orderBy(desc(documents.updated)).limit(limit);
  return rows.map(({ id: rowId, data, updated }) => ({ id: rowId, data: collection === 'proj' ? projectView(data, actor) : data, updated }));
}

function uploadedPath(value: unknown): value is string {
  return typeof value === 'string' && /^avehub\/[\w-]{1,128}\/[\w.-]{1,180}$/.test(value) && !value.includes('..') && acceptedFiles.test(value);
}

async function writeDoc(args: Data, actor: Actor, deleting = false) {
  const { c: collection, i: id, d: input } = args;
  requireThat(clientCollections.has(collection) && validId(id), 400, 'invalid_document');
  const current = await one(collection, id);
  requireThat(actor.admin || !(await one('cfg', 'g'))?.data.ban?.[actor.id], 403, 'denied');
  const owned = current?.owner === actor.id;
  if (deleting) {
    requireThat(current && (actor.admin || (owned && ['chat', 'dm', 'team', 'proj'].includes(collection))));
    const removed = await db().delete(documents).where(and(key(collection, id), eq(documents.updated, current.updated))).returning();
    requireThat(removed.length, 409, 'conflict');
    return true;
  }
  requireThat(object(input), 400, 'invalid_document');
  let data: Data = input;
  let owner = current?.owner ?? actor.id;
  const profile = (await one('acc', actor.id))?.data;
  const author = text(profile?.name, 24) || actor.name;
  if (collection === 'acc' || collection === 'board') {
    requireThat(id === actor.id || actor.admin);
    const n = text(input.name, 24), pts = count(input.pts), ok = count(input.ok), all = count(input.all);
    requireThat(n, 400, 'invalid_name');
    owner = id;
    data = collection === 'acc'
      ? { name: n, av: cleanImage(input.av), l: count(input.l, 3) || 1, pts, ok, all,
          bio: text(input.bio, 160), cr: current?.data.cr || Date.now(), ls: Date.now() }
      : { name: text((await one('acc', id))?.data.name, 24) || n, avatar: cleanImage(input.avatar),
          lvl: count(input.lvl, 3) || 1, pts, ok, all, t: Date.now() };
  } else if (collection === 'cfg') {
    requireThat(actor.admin && id === 'g');
  } else if (collection === 'chat' || collection === 'dm') {
    requireThat(!current || owned || actor.admin && current.data.adm);
    if (collection === 'dm') requireThat(await canReadThread(current?.data.th ?? input.th, actor));
    const image = cleanImage(input.im), message = text(input.m, 2000);
    requireThat(message || image, 400, 'invalid_message');
    const adm = current ? Boolean(current.data.adm) : actor.admin && Boolean(input.adm);
    data = { u: adm ? 'admin' : owner, n: adm ? 'Admin' : author, t: current?.data.t ?? Date.now(), m: message,
      ...(image ? { im: image } : {}), ...(adm ? { adm: 1 } : {}), ...(current ? { ed: 1, r: current.data.r } : {}),
      ...(collection === 'dm' ? { th: current?.data.th ?? input.th } : {}),
      ...(validId(input.rep) ? { rep: input.rep } : {}) };
  } else if (collection === 'proj') {
    requireThat(!current || owned || actor.admin || projectMember(current, actor));
    requireThat(!current || Number(input.base_t) === Number(current.data.t), 409, 'conflict');
    const name = text(input.name, 100);
    requireThat(name, 400, 'invalid_name');
    if (!current || current.data.name !== name) {
      const duplicate = await db().select({ id: documents.id }).from(documents).where(and(eq(documents.collection, 'proj'),
        eq(documents.owner, owner), sql`lower(${documents.data}->>'name') = lower(${name})`)).limit(1);
      requireThat(!duplicate.length, 409, 'duplicate_project');
    }
    requireThat(Array.isArray(input.files) && input.files.length > 0 && input.files.length <= 12, 400, 'invalid_files');
    const files = input.files.map((file: Data) => {
      requireThat(object(file), 400, 'invalid_file');
      const path = file.storagePath;
      const kept = Array.isArray(current?.data.files) && current.data.files.some((original: Data) => original.storagePath === path);
      requireThat(!path || uploadedPath(path) && (kept || path.split('/')[1] === actor.id), 400, 'invalid_file');
      const content = typeof file.content === 'string' ? file.content.slice(0, 80000) : '';
      return { name: text(file.name, 180), path: text(file.path, 250), size: count(file.size), storagePath: path || '',
        content: /^data:/i.test(content) && !publicImage.test(content) && !pdfData.test(content) ? '' : content };
    });
    const time = Math.max(Date.now(), Number(current?.data.t || 0) + 1);
    const manage = !current || owned || actor.admin;
    const versions = Array.isArray(input.versions) ? input.versions.filter(object).slice(0, 100)
      .map((version) => ({ v: text(version.v, 60), dt: text(version.dt, 20) })) : [];
    data = { name, uid: owner, author: current?.data.author || author, logo: cleanImage(input.logo), files, versions,
      lang: text(input.lang, 20), desc: text(input.desc, 500), dt: current?.data.dt || now().slice(0, 10), ver: text(input.ver, 60),
      comments: current?.data.comments ?? [], stars_by: current?.data.stars_by ?? [actor.id],
      vis: manage ? (input.vis === 'private' ? 'private' : 'public') : current.data.vis,
      collabs: manage ? (Array.isArray(input.collabs) ? input.collabs.filter(validId).slice(0, 30) : []) : current.data.collabs,
      t: time, base_t: time };
  } else if (collection === 'team') {
    const previous = Array.isArray(current?.data.m) ? current.data.m : [];
    const members = [...new Set<string>(Array.isArray(input.m) ? input.m.filter(validId).slice(0, 100) : [])];
    if (!current) requireThat(members.length === 1 && members[0] === actor.id);
    if (current && !owned && !actor.admin) {
      requireThat(previous.filter((entry) => entry !== actor.id).length === members.filter((entry) => entry !== actor.id).length &&
        previous.every((entry) => entry === actor.id || members.includes(entry)) && text(input.n, 60) === current.data.n);
      data = { ...current.data, m: members };
    } else data = { n: text(input.n, 60), o: owner, m: members, t: count(input.t, Date.now()) };
  } else if (collection === 'tr' || collection === 'rep' || collection === 'cert') {
    requireThat(!current || owned || actor.admin);
    if (collection === 'tr') requireThat(validId(input.tm) && await canReadThread(`T${input.tm}`, actor));
    data = collection === 'tr' ? { ...input, u: actor.id } : collection === 'cert'
      ? { n: author, t: text(input.t), pts: count(profile?.pts), dt: text(input.dt, 40) }
      : { ...input, u: actor.id };
  }
  const saved = (await put(collection, id, owner, data, current)).data;
  return collection === 'proj' ? projectView(saved, actor) : saved;
}

const subscription = async (actor: Actor) => {
  if (actor.admin) return { active: true, tier: 'admin', status: 'active' };
  const record = (await one('subs', actor.id))?.data;
  if (!record) return { active: false, tier: 'free', status: 'none' };
  const active = record.status === 'active' && Date.parse(String(record.expires_at)) > Date.now();
  return { ...record, active, status: active ? 'active' : record.status === 'revoked' ? 'revoked' : 'expired' };
};

const logEvent = (owner: string, event: string, status: string, reason: string) => put('events', randomUUID(), owner, {
  user_key: owner, event_type: event, status, reason, created_at: now(),
});

const audit = (actor: Actor, action: string, target: string) => put('audit', randomUUID(), actor.id, {
  action, target, details: { target }, created_at: now(),
});

async function rpc(name: string, args: Data, actor: Actor | null) {
  if (name === 'adm_check') return !!actor?.admin;
  requireThat(actor, 401, 'auth_required');
  if (name.startsWith('adm_')) requireThat(actor.admin);
  const profile = (await one('acc', actor.id))?.data;
  const author = text(profile?.name, 24) || actor.name;
  const ownedRows = async (collection: string, limit: number) => contents(await list(collection, actor.id, limit));
  switch (name) {
    case 'put_doc': case 'adm_put': return writeDoc(args, actor);
    case 'del_doc': case 'adm_del': return writeDoc(args, actor, true);
    case 'react_doc': {
      const { c: collection, i: id, emo } = args;
      requireThat(['chat', 'dm'].includes(collection) && validId(id) && typeof emo === 'string' && /^\p{Extended_Pictographic}(?:\uFE0F)?$/u.test(emo), 400, 'invalid_reaction');
      const row = await one(collection, id);
      requireThat(row && (collection === 'chat' || await canReadThread(row.data.th, actor)));
      const reactions = object(row.data.r) ? row.data.r : {};
      const ids = Array.isArray(reactions[emo]) ? reactions[emo].filter((id) => id !== actor.id) : [];
      if (args.on_) ids.push(actor.id);
      await put(collection, id, row.owner, { ...row.data, r: { ...reactions, [emo]: ids.slice(-300) } }, row);
      return true;
    }
    case 'ave_check_premium': return subscription(actor);
    case 'project_action': {
      requireThat(validId(args.id), 400, 'invalid_id');
      const row = await one('proj', args.id);
      requireThat(row && mayReadProject(row, actor), 404, 'not_found');
      requireThat(actor.admin || !(await one('cfg', 'g'))?.data.ban?.[actor.id]);
      const stars = Array.isArray(row.data.stars_by) ? row.data.stars_by : [];
      let comments = Array.isArray(row.data.comments) ? row.data.comments : [];
      let updatedStars = stars;
      if (args.action === 'star') updatedStars = stars.includes(actor.id) ? stars.filter((id) => id !== actor.id) : [...stars, actor.id];
      else if (args.action === 'comment') {
        const message = text(args.message, 300);
        requireThat(message && comments.length < 250, 400, 'invalid_message');
        comments = [...comments, { id: randomUUID(), u: actor.id, n: author, m: message, t: Date.now() }];
      } else if (args.action === 'remove_comment') {
        const item = comments.find((comment) => comment.id === args.comment);
        requireThat(item && (item.u === actor.id || actor.admin));
        comments = comments.filter((comment) => comment.id !== args.comment);
      } else throw new HttpError(400, 'invalid_action');
      const saved = await put('proj', row.id, row.owner, { ...row.data, comments, stars_by: updatedStars }, row);
      return projectView(saved.data, actor);
    }
    case 'ave_my_security': {
      const rows = await db().select().from(sessions).where(and(eq(sessions.owner, actor.id), isNull(sessions.revoked),
        gt(sessions.created, new Date(Date.now() - sessionLifetime * 1000).toISOString()))).orderBy(desc(sessions.seen)).limit(30);
      return { ok: true, events: await ownedRows('events', 15), appeals: await ownedRows('appeals', 10),
        subscription: await subscription(actor), sessions: rows.map((row) => ({ id: row.id, device_label: row.device,
          created_at: row.created, last_seen: row.seen, last_seen_at: row.seen, revoked_at: row.revoked })) };
    }
    case 'ave_revoke_session': {
      requireThat(validId(args.p_sid), 400, 'invalid_id');
      const rows = await db().update(sessions).set({ revoked: now() }).where(and(eq(sessions.owner, actor.id), eq(sessions.id, args.p_sid), isNull(sessions.revoked))).returning();
      requireThat(rows.length, 404, 'not_found');
      await logEvent(actor.id, 'session_revoked', 'ok', 'Sessiya bekor qilindi');
      return { ok: true };
    }
    case 'ave_submit_appeal': {
      const message = text(args.p_msg, 1500), reason = text(args.p_reason, 120);
      requireThat(message.length >= 5, 400, 'invalid_message');
      const recent = await ownedRows('appeals', 3);
      requireThat(recent.filter((item) => Date.now() - Date.parse(String(item.created_at)) < 3600000).length < 3, 429, 'rate_limited');
      const id = randomUUID();
      await put('appeals', id, actor.id, { user_key: actor.id, user_name: author, reason, message, status: 'pending', created_at: now() });
      await logEvent(actor.id, 'appeal_submitted', 'pending', reason);
      return { ok: true, id };
    }
    case 'ave_my_questions': return ownedRows('questions', 50);
    case 'ave_submit_question': {
      requireThat((await subscription(actor)).active, 403, 'premium_required');
      const id = args.p_id, prompt = text(args.p_q, 2000), options = Array.isArray(args.p_opts) ? args.p_opts.map((option) => text(option, 450)) : [];
      const answer = Number(args.p_ans);
      requireThat(validId(id) && prompt.length >= 5 && options.length === 4 && options.every(Boolean) && Number.isInteger(answer) && answer >= 0 && answer < options.length, 400, 'invalid_question');
      const previous = await one('questions', id);
      requireThat(!previous || previous.owner === actor.id && ['draft', 'needs_changes', 'rejected'].includes(String(previous.data.status)));
      const status = args.p_status === 'draft' ? 'draft' : 'pending';
      await put('questions', id, actor.id, { author_key: actor.id, author_name: author, topic: text(args.p_topic),
        difficulty: text(args.p_diff), q_text: prompt, opts: options, ans: answer, explain: text(args.p_exp, 2000),
        img: cleanImage(args.p_img), quality_score: count(args.p_qscore, 100), quality_notes: Array.isArray(args.p_qnotes)
          ? args.p_qnotes.map((note) => text(note)).slice(0, 10) : [], status, created_at: previous?.data.created_at ?? now(), updated_at: now() }, previous);
      return { ok: true, id, status };
    }
    case 'ave_submit_proposal': {
      requireThat((await subscription(actor)).active, 403, 'premium_required');
      const id = args.p_id, title = text(args.p_title, 140), message = text(args.p_body, 2000);
      requireThat(validId(id) && ['idea', 'improve', 'new_q'].includes(args.p_kind) && title.length >= 3 && message.length >= 5, 400, 'invalid_proposal');
      await put('proposals', id, actor.id, { author_name: author, kind: args.p_kind, title, body: message, status: 'open', created_at: now() });
      return { ok: true, id };
    }
    case 'adm_set_premium': {
      const id = args.p_user;
      requireThat(validId(id) && await one('acc', id), 404, 'not_found');
      const enabled = args.p_active === true;
      await put('subs', id, id, { user_key: id, tier: 'premium', status: enabled ? 'active' : 'revoked', started_at: now(),
        expires_at: new Date(Date.now() + count(args.p_days, 3660) * 86400000).toISOString() }, await one('subs', id));
      await audit(actor, enabled ? 'grant_premium' : 'revoke_premium', id);
      return { ok: true };
    }
    case 'adm_resolve_appeal': case 'adm_moderate_question': {
      const isAppeal = name === 'adm_resolve_appeal', collection = isAppeal ? 'appeals' : 'questions';
      const id = args.p_id, status = args.p_status;
      requireThat(validId(id) && (isAppeal ? ['approved', 'rejected'] : ['approved', 'rejected', 'needs_changes', 'in_review']).includes(status), 400, 'invalid_status');
      const record = await one(collection, id);
      requireThat(record && record.data.status !== 'draft', 404, 'not_found');
      const message = text(args.p_note, 500);
      await put(collection, id, record.owner, { ...record.data, status, ...(isAppeal
        ? { admin_note: message, resolved_at: now() } : { mod_note: message, updated_at: now() }) }, record);
      await audit(actor, name, id);
      return { ok: true };
    }
    case 'adm_get_dashboard': {
      const groups = ['subs', 'appeals', 'questions', 'audit', 'events'];
      const [subs, appeals, questions, auditRows, events] = await Promise.all(groups.map(async (group) => contents(await list(group, undefined, 50))));
      return { subs, subscriptions: subs, appeals, questions: questions.filter((row) => row.status !== 'draft'), audit: auditRows, events, fails_24h: 0 };
    }
    case 'adm_backup_export': {
      const exported: Record<string, Row[]> = {};
      for (const group of [...clientCollections].filter((collection) => collection !== 'dm').concat(['subs', 'appeals', 'questions', 'proposals', 'audit'])) {
        exported[group] = await list(group, undefined, 300);
      }
      await audit(actor, 'backup_export', 'documents');
      return { version: '5.1.2', exported_at: now(), docs: exported };
    }
    default: throw new HttpError(404, 'not_found');
  }
}

async function files(request: Request, url: URL, actor: Actor | null, context: RouteContext) {
  const path = url.searchParams.get('path');
  requireThat(uploadedPath(path), 400, 'invalid_file');
  const fileOwner = path.split('/')[1];
  const store = context.deploy?.context === 'production'
    ? getStore({ name: 'avehub-files', consistency: 'strong' })
    : getDeployStore({ name: 'avehub-files', consistency: 'strong' });
  if (request.method === 'POST') {
    requireThat(actor && actor.id === fileOwner);
    const content = await body(request, 5 * 1024 * 1024);
    requireThat(content.length > 0, 400, 'empty_file');
    await store.set(path, new Blob([new Uint8Array(content)]));
    return json({ path });
  }
  if (request.method === 'DELETE') {
    requireThat(actor && (actor.id === fileOwner || actor.admin));
    await store.delete(path);
    return json(true);
  }
  requireThat(request.method === 'GET', 405, 'method_not_allowed');
  if (actor?.id !== fileOwner && !actor?.admin) {
    const id = url.searchParams.get('project');
    const project = validId(id) ? await one('proj', id) : undefined;
    requireThat(project && mayReadProject(project, actor) && Array.isArray(project.data.files) &&
      project.data.files.some((file: Data) => file.storagePath === path));
  }
  const content = await store.get(path, { type: 'arrayBuffer' });
  requireThat(content, 404, 'not_found');
  return new Response(content, { headers: { ...cacheHeaders, 'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${path.split('/').at(-1)}"` } });
}

export default async (request: Request, context: RouteContext = {}) => {
  const url = new URL(request.url);
  try {
    requireThat(['GET', 'POST', 'DELETE'].includes(request.method), 405, 'method_not_allowed');
    if (request.method !== 'GET') {
      requireThat(request.headers.get('sec-fetch-site') !== 'cross-site' &&
        request.headers.get('origin') === (context.url?.origin ?? url.origin));
    }
    if (url.pathname === '/api/health' && request.method === 'GET') {
      await db().select({ id: documents.id }).from(documents).limit(1);
      return json({ ok: true });
    }
    if (url.pathname === '/api/session') return await sessionRoute(request, context);
    if (url.pathname === '/api/docs' && request.method === 'GET') {
      const collection = (url.searchParams.get('coll') || '').replace(/^eq\./, '');
      return json(await readDocs(url, publicCollections.has(collection) ? null : await signedIn(request, context)));
    }
    if (url.pathname === '/api/proposals' && request.method === 'GET') return json(contents(await list('proposals', undefined, 40)));
    if (url.pathname === '/api/files') return await files(request, url, await signedIn(request, context), context);
    if (url.pathname.startsWith('/api/rpc/') && request.method === 'POST') {
      return json(await rpc(url.pathname.split('/').at(-1)!, await jsonBody(request), await signedIn(request, context)));
    }
    return json({ message: 'not_found' }, 404);
  } catch (error) {
    if (error instanceof HttpError) return json({ message: error.message }, error.status);
    return json({ message: 'server_unavailable' }, 503);
  }
};
