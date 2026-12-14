// Helpers for folder uploads: checking the relative path a client sends, the
// limits from the environment, and the files each folder upload declared. Pure of server
// state, like resume.js, so it can be tested alone.
import { isPartialName, nameTooLong, ID_RE } from './resume.js';

const SEG_MAX = 200;
const HEX_TAIL = /\.[0-9a-f]{32}$/i;

// The same rules as the server's safeName, plus: the segment must already be
// trimmed, because a name with edge spaces would be stored under a different
// name than the one the client asked for. Length is judged separately, since
// a file name and a folder name are limited differently.
function plainSegment(s) {
  if (typeof s !== 'string') return false;
  const n = s.trim();
  if (!n || n === '.' || n === '..') return false;
  if (s.includes('/') || s.includes('\\') || s.includes('\0')) return false;
  // Leftover %XX escapes are refused, never normalised:
  // a name that still holds an escape after decoding was encoded twice.
  if (/%[0-9a-f]{2}/i.test(s)) return false;
  return n === s;
}

// Segments are already decoded here. All but the last are folders; the last
// is the file.
function checkNames(segments) {
  if (!Array.isArray(segments) || !segments.length) return 'bad path';
  const last = segments.length - 1;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (i < last) {
      // A folder is limited by characters, like safeName, and by bytes, which
      // is what the filesystem counts.
      if (!plainSegment(s) || isPartialName(s) || s.length > SEG_MAX || Buffer.byteLength(s) > 255) return 'bad path';
      continue;
    }
    if (!plainSegment(s)) return 'bad path';
    if (isPartialName(s) || HEX_TAIL.test(s)) return 'bad filename';
    // Only a name that is otherwise valid is reported as too long.
    if (s.length > SEG_MAX || nameTooLong(s)) return 'file name too long';
  }
  return null;
}

// `raw` is the path after /api/upload as it came on the wire: still
// %-encoded, with its leading "/". Each segment is decoded on its own, so an
// encoded dot or slash is judged after decoding, and anything that still
// holds a %XX escape afterwards (a double encoding) is refused.
export function parseFolderPath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return { ok: false, error: 'bad path' };
  if (raw.includes('\\')) return { ok: false, error: 'bad path' };
  const segments = [];
  for (const piece of raw.split('/').slice(1)) {
    try { segments.push(decodeURIComponent(piece)); }
    catch { return { ok: false, error: 'bad path' }; }
  }
  const error = checkNames(segments);
  return error ? { ok: false, error } : { ok: true, segments };
}

// The same checks for segments that are already decoded, plus the depth cap.
export function checkSegments(segments, { maxDepth }) {
  const error = checkNames(segments);
  if (error) return { ok: false, error };
  if (segments.length - 1 > maxDepth) return { ok: false, error: 'folder too deep' };
  return { ok: true };
}

const CAP_RE = /^[1-9][0-9]{0,8}$/;
const cap = (v, def) => (typeof v === 'string' && CAP_RE.test(v) ? Number(v) : def);
export const folderCaps = (env) => ({
  maxDepth: cap(env.FOLDER_UPLOAD_MAX_DEPTH, 16),
  maxFiles: cap(env.FOLDER_UPLOAD_MAX_FILES, 5000),
});

// The files a folder upload declared up front, so the server can tell which
// paths belong to it. Bounded itself: idle runs expire and the oldest-touched
// is dropped when too many are held.
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
export function createFolderRuns({ maxFiles, maxRuns = 64, ttlMs = 24 * 3600e3 }) {
  const runs = new Map();   // runId -> { paths: Set, finished: Set, over, touched }
  const expire = (now) => {
    for (const [k, r] of runs) if (now - r.touched > ttlMs) runs.delete(k);
  };
  return {
    declare(runId, paths, now) {
      expire(now);
      if (runs.has(runId)) return { ok: false, error: 'folder upload already declared' };
      if (!Array.isArray(paths) || paths.length > maxFiles) return { ok: false, error: 'too many files in one folder upload' };
      while (runs.size >= maxRuns) {
        let oldest = null;
        for (const [k, r] of runs) if (oldest === null || r.touched < runs.get(oldest).touched) oldest = k;
        runs.delete(oldest);
      }
      runs.set(runId, { paths: new Set(paths), finished: new Set(), over: false, touched: now });
      return { ok: true };
    },
    allow(runId, path, now) {
      expire(now);
      const r = runs.get(runId);
      if (!r) return 'unknown folder upload';
      if (r.over) return 'folder upload is over';
      if (!r.paths.has(path)) return 'not part of this folder upload';
      if (r.finished.has(path)) return 'already uploaded in this folder upload';
      r.touched = now;
      return null;
    },
    finish(runId, path) {
      const r = runs.get(runId);
      if (r && r.paths.has(path)) r.finished.add(path);
    },
    close(runId, counts, maxFilesCap) {
      const r = runs.get(runId);
      const bad = { ok: false, error: 'bad folder summary' };
      if (!r || r.over || !counts || typeof counts !== 'object') return bad;
      for (const k of ['files', 'uploaded', 'blocked', 'skipped', 'failed', 'bytes', 'leftOut']) {
        if (!isCount(counts[k])) return bad;
      }
      for (const k of ['files', 'uploaded', 'blocked', 'skipped', 'failed']) {
        if (counts[k] > maxFilesCap) return bad;
      }
      if (counts.uploaded + counts.blocked + counts.skipped > r.paths.size) return bad;
      r.over = true;
      return { ok: true, declared: r.paths.size };
    },
    size: () => runs.size,
  };
}
