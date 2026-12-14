// Helpers for resumable uploads: validating what the client sends, naming the
// partial files, the sidecar that describes each one, and cleaning up the
// ones nobody came back for. Pure of server state, so it can be tested alone.
import fsp from 'node:fs/promises';
import path from 'node:path';

export const ID_RE = /^[0-9a-f]{32}$/;
export const UINT_RE = /^[0-9]{1,16}$/;

const uint = (v) => UINT_RE.test(v) && Number(v) <= Number.MAX_SAFE_INTEGER;
const isUint = (n) => Number.isSafeInteger(n) && n >= 0;

// Everything here comes from the query string, so it is untrusted.
export function parseUploadQuery(sp) {
  const one = (key) => {
    const all = sp.getAll(key);
    if (all.length > 1) return { error: `repeated ${key}` };
    return { value: all.length ? all[0] : null };
  };
  const out = { ok: true };
  for (const key of ['id', 'offset', 'size', 'lastModified', 'mode']) {
    const r = one(key);
    if (r.error) return { ok: false, error: r.error };
    if (r.value === null) { out[key] = null; continue; }
    if (key === 'mode') out.mode = r.value;
    else if (key === 'id') {
      if (!ID_RE.test(r.value)) return { ok: false, error: 'bad id' };
      out.id = r.value;
    } else {
      if (!uint(r.value)) return { ok: false, error: `bad ${key}` };
      out[key] = Number(r.value);
    }
  }
  const { id, offset, size, lastModified, mode } = out;
  // The folder id only rides along when the client sent one, so plain
  // uploads see exactly the result they always did.
  const f = one('folder');
  if (f.error) return { ok: false, error: f.error };
  if (f.value !== null && !ID_RE.test(f.value)) return { ok: false, error: 'bad folder' };
  if (id === null) {
    if (offset !== null || size !== null || lastModified !== null || f.value !== null) return { ok: false, error: 'id required' };
  } else if (size === null || lastModified === null) {
    return { ok: false, error: 'size and lastModified required' };
  }
  return f.value === null ? { ok: true, id, offset, size, lastModified, mode }
    : { ok: true, id, offset, size, lastModified, mode, folder: f.value };
}

export const partName = (name, id) => `${name}.${id}.part`;
export const sidecarName = (name, id) => `${name}.${id}.part.json`;
// The longest suffix ever added to a name.
export const PART_SUFFIX_MAX = Buffer.byteLength('.' + 'f'.repeat(32) + '.part.json.tmp');
export const isPartialName = (name) => /\.part(\.json(\.tmp)?)?$/i.test(name);
// For text that reaches a log: a partial-shaped name keeps its shape but not
// its id, which is a secret. Anything else passes through unchanged.
export const redactId = (s) => typeof s === 'string'
  ? s.replace(/\.[0-9a-f]{32}(?=\.part(\.json(\.tmp)?)?(\/|$))/gi, '.<id>') : s;
export const nameTooLong = (name) => Buffer.byteLength(name) + PART_SUFFIX_MAX > 255;

export function validateSidecar(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (o.v !== 1) return null;
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) return null;
  const p = o.path;
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0') || p.split('/').includes('..')
      || path.posix.normalize(p) !== p || p.includes('//') || p.endsWith('/')) return null;
  if (typeof o.name !== 'string' || !o.name || o.name !== path.posix.basename(p)) return null;
  for (const k of ['size', 'lastModified', 'created', 'lastActivity', 'resumes']) if (!isUint(o[k])) return null;
  if (o.mode !== null && o.mode !== 'keep' && o.mode !== 'replace') return null;
  if (o.state !== 'open' && o.state !== 'finishing') return null;
  const { v, id, path: pp, name, size, lastModified, created, lastActivity, resumes, mode, state } = o;
  return { v, id, path: pp, name, size, lastModified, created, lastActivity, resumes, mode, state };
}

export async function readSidecar(file) {
  try { return validateSidecar(JSON.parse(await fsp.readFile(file, 'utf8'))); }
  catch { return null; }
}

export async function writeSidecar(file, obj) {
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj), { mode: 0o600 });
  await fsp.rename(tmp, file);
}

const rm = (f) => fsp.rm(f, { force: true });
const NEW_PART = /^(.+)\.([0-9a-f]{32})\.part$/;
// A stale sidecar temp file: only this exact shape is ours to delete.
const OWN_TMP = /^(.+)\.[0-9a-f]{32}\.part\.json\.tmp$/;
const NEW_SIDECAR = /^(.+)\.([0-9a-f]{32})\.part\.json$/;
// What the console may say about a file: the id is a secret, so it is left out.
const label = (rel) => '/' + rel.split(path.sep).join('/').replace(/\.[0-9a-f]{32}\.part(\.json(\.tmp)?)?$/, '');

async function* walk(dir) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) yield* walk(path.join(dir, e.name));
    else if (e.isFile()) yield { dir, name: e.name };
  }
}

export async function scanPartials(root, now, ttlMs) {
  const registry = new Map(), removed = new Set();
  const kept = new Set();            // .part files that belong to a registered upload; the rest are orphans
  const parts = [];
  // An undeletable file is skipped, not fatal: startup must go on without it.
  const drop = async (dir, name) => {
    try { await rm(path.join(dir, name)); } catch { return; }
    removed.add(label(path.relative(root, path.join(dir, name))));
  };

  for await (const { dir, name } of walk(root)) {
    if (OWN_TMP.test(name)) { await drop(dir, name); continue; }
    if (NEW_PART.test(name)) { parts.push({ dir, name }); continue; }
    if (name.endsWith('.part')) { await drop(dir, name); continue; }   // old-style
    const m = NEW_SIDECAR.exec(name);
    if (!m) continue;
    const meta = await readSidecar(path.join(dir, name));
    const own = meta && meta.id === m[2] && meta.name === m[1]
      && path.join(root, meta.path) === path.join(dir, meta.name);
    const part = path.join(dir, partName(m[1], m[2]));
    const hasPart = own && await fsp.lstat(part).then((s) => s.isFile(), () => false);
    if (!hasPart || now - meta.lastActivity > ttlMs || registry.has(meta.id)) { await drop(dir, name); continue; }
    kept.add(part);
    meta.lastActivity = Math.min(meta.lastActivity, now);   // a future stamp must not pin it forever
    registry.set(meta.id, { id: meta.id, dir, name: meta.name, part, json: path.join(dir, name), meta });
  }
  for (const { dir, name } of parts) if (!kept.has(path.join(dir, name))) await drop(dir, name);
  return { registry, removed: [...removed] };
}

// `remove(entry)` does the deleting (default: unlink both files). The server
// passes one that takes the upload's lock and re-checks; it answers false to
// skip an entry that became busy, and throws to keep it for the next sweep.
const rmBoth = async (e) => { await rm(e.part); await rm(e.json); return true; };
export async function sweepPartials(registry, now, ttlMs, isBusy = () => false, remove = rmBoth) {
  const removed = [];
  for (const [id, e] of [...registry]) {
    if (now - Math.min(e.meta.lastActivity, now) <= ttlMs || isBusy(id)) continue;
    try { if (!(await remove(e))) continue; } catch { continue; }   // keep it registered, retry next sweep
    registry.delete(id);
    removed.push(path.posix.join(e.meta.path));
  }
  return removed;
}

// Eviction at the cap: the oldest idle partial that nobody owns. `isBusy(id)`
// covers a live request, a scan in progress or a held lock. An entry whose
// lastActivity is in the future counts as just touched.
export function pickEvictable(registry, now, minIdleMs, isBusy = () => false, skip = new Set()) {
  let best = null;
  for (const [id, e] of registry) {
    if (skip.has(id) || isBusy(id)) continue;
    const last = Math.min(e.meta.lastActivity, now);
    if (now - last < minIdleMs) continue;
    if (!best || last < Math.min(best.meta.lastActivity, now)) best = e;
  }
  return best;
}

// Bytes the other open partials still expect: sum of (size - held) for each.
// `items` is [{ size, held }]; a partial that holds more than its size owes nothing.
export const outstandingBytes = (items) =>
  items.reduce((sum, { size, held }) => sum + Math.max(0, size - held), 0);

// Room for this upload on top of what the others have been promised.
export const enoughSpace = (freeBytes, size, outstanding = 0) => freeBytes >= size + outstanding;
