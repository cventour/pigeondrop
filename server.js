#!/usr/bin/env node
// Pigeondrop — a small self-hosted file manager.
//
// Node standard library only. Uploads arrive as a raw PUT body rather than
// multipart/form-data, which removes the only reason this would need a
// dependency: no parser to keep current, and the body streams straight to
// disk, so a 4 GB installer never lands in memory.
//
// Binds loopback by default; set HOST to expose it. There is no
// authentication, so it assumes a network you trust.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { settingsDiff } from './settings-diff.js';
import { parseUploadQuery, partName, sidecarName, isPartialName, nameTooLong, redactId, writeSidecar, scanPartials, sweepPartials, pickEvictable, outstandingBytes, enoughSpace, ID_RE } from './resume.js';
import { parseFolderPath, checkSegments, folderCaps, createFolderRuns } from './folder.js';
import { VIEW_MAX, NO_PREVIEW, viewKind, imageMatches, previewText } from './view.js';

// Before anything touches disk or network: no folder is created, nothing listens.
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(`Pigeondrop: a small self-hosted file drop that serves one folder over HTTP.

Usage:
  pigeondrop
  node server.js

Settings are environment variables, all optional:
  REPO_ROOT                 Folder to serve (default: ./files)
  PORT                      Port to listen on (default: 3001)
  HOST                      Address to bind (default: 127.0.0.1)
  REPO_TITLE                Page title and heading (default: Pigeondrop)
  REPO_SUBTITLE             Line under the heading (default: Drop files in. Take files out.)
  SETTINGS_FILE             Where changes made on the Settings page are kept
                            (default: settings.json; the README says where)
  ACTIVITY_LOG              Set to off to stop the activity log (default: on)
  QUICK_LOOK                Set to off to stop previews in the page (default: on)
  PARTIAL_UPLOADS_MAX       Unfinished uploads held at once (default: 16)
  PARTIAL_TTL_HOURS         Hours before an unfinished upload is removed (default: 24)
  FOLDER_UPLOAD_MAX_DEPTH   Folder levels an uploaded folder may go (default: 16)
  FOLDER_UPLOAD_MAX_FILES   Files one folder upload may hold (default: 5000)
  TRUST_PROXY               Set to on behind one proxy you control (default: off)

By default it listens on http://127.0.0.1:3001

More: https://github.com/cventour/pigeondrop#readme
`);
  process.exit(0);
}

// Resolved, because safe() compares against this string: a relative
// REPO_ROOT would never match an absolute resolved path, and every
// request would fail the containment check.
const ROOT = path.resolve(process.env.REPO_ROOT || path.join(process.cwd(), 'files'));
const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(import.meta.dirname, 'public');
// Settings changed from the page live here, not in ROOT: that is what people
// browse, zip and hand out, and a scanner address has no business in it.
// Under systemd, StateDirectory= names a place the service may write even with
// ProtectSystem=strict, and the code directory is not one of them.
// Run through npx or a global install, the code sits in npm's cache or a
// root-owned folder, so settings go beside the files folder in the working
// directory instead, where they survive an upgrade.
const CODE_DIR = import.meta.dirname.split(path.sep).includes('node_modules')
  ? process.cwd() : import.meta.dirname;
const SETTINGS_FILE = path.resolve(process.env.SETTINGS_FILE
  || path.join(process.env.STATE_DIRECTORY?.split(':')[0] || CODE_DIR, 'settings.json'));

// Branding is configuration, not code: one binary, any deployment.
const TITLE = process.env.REPO_TITLE || 'Pigeondrop';
const SUBTITLE = process.env.REPO_SUBTITLE || 'Drop files in. Take files out.';
const QUICK_LOOK_ON = String(process.env.QUICK_LOOK || '').toLowerCase() !== 'off';

// Unfinished resumable uploads: how many the server will hold at once, and how
// long one may sit untouched before it is cleaned up.
const PARTIAL_MAX = Number(process.env.PARTIAL_UPLOADS_MAX) || 16;
// A partial must have been idle this long before a new upload may evict it at
// the cap: longer than the client's 60 s backoff plus its 30 s stall.
// PARTIAL_EVICT_IDLE_MS is a tests-only setting, so the tests need not wait 5 minutes.
const PARTIAL_EVICT_IDLE_MS = Number(process.env.PARTIAL_EVICT_IDLE_MS) || 5 * 60e3;
const PARTIAL_TTL_MS = (Number(process.env.PARTIAL_TTL_HOURS) || 24) * 3600e3;

// Limits for folder uploads, and the files each folder upload has declared.
const FOLDER_CAPS = folderCaps(process.env);
const folderRuns = createFolderRuns({ maxFiles: FOLDER_CAPS.maxFiles });
const BUSY = 'too many folder uploads in progress';   // folder.js answers with the same words

// --- path safety -----------------------------------------------------------
// Everything the client sends is untrusted. Resolve it and confirm the result
// is still inside ROOT: `..`, absolute paths and symlink-shaped names all
// collapse here rather than somewhere further in.
function safe(rel) {
  const full = path.resolve(ROOT, '.' + path.posix.resolve('/', rel || '/'));
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) return null;
  return full;
}

// A single path component, for rename and mkdir. No separators, no dot-names.
function safeName(name) {
  if (typeof name !== 'string') return null;
  const n = name.trim();
  if (!n || n === '.' || n === '..') return null;
  if (n.includes('/') || n.includes('\\') || n.includes('\0')) return null;
  if (n.length > 200) return null;
  return n;
}

const json = (res, code, body) => {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8',
                        'content-length': Buffer.byteLength(s) });
  res.end(s);
};

// BODY_IDLE_MS is a tests-only setting (a short idle limit); anything else
// than a positive number leaves the default.
const BODY_IDLE_MS = Number(process.env.BODY_IDLE_MS) > 0 ? Number(process.env.BODY_IDLE_MS) : 30000;

// The idle timer runs only while waiting for body bytes and is cleared when the
// body ends (or fails), so a slow answer afterwards is never cut. Clearing
// leaves the socket without a timer until Node's own resOnFinish gives it the
// keep-alive timer back once the response is sent.
async function readBody(req, limit) {
  let size = 0; const chunks = [];
  req.setTimeout(BODY_IDLE_MS, () => req.destroy());
  // Read by events, not for-await: leaving a for-await loop early destroys the
  // request and its socket, and the 413 would have nowhere to go.
  try {
    await new Promise((resolve, reject) => {
      const off = () => { req.off('data', onData); req.off('end', onEnd); req.off('error', onErr); req.off('close', onClose); };
      const onData = (c) => {
        size += c.length;
        if (size > limit) { off(); req.pause(); return reject(Object.assign(new Error('body too large'), { status: 413 })); }
        chunks.push(c);
      };
      const onEnd = () => { off(); resolve(); };
      const onErr = (e) => { off(); reject(e); };
      const onClose = () => { off(); if (req.complete) resolve(); else reject(new Error('connection closed')); };
      req.on('data', onData); req.once('end', onEnd); req.once('error', onErr); req.once('close', onClose);
    });
  } finally {
    if (!req.socket?.destroyed) req.setTimeout(0);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, limit = 64 * 1024) {
  return JSON.parse((await readBody(req, limit)).toString('utf8') || '{}');
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.pdf': 'application/pdf',
};

// --- settings --------------------------------------------------------------
// One small JSON file, read once and rewritten whole. Validated on the way in
// and again on the way out of disk, so a hand-edited file cannot put the
// scanner client into a state the page could not have produced.
const ICAP_DEFAULTS = {
  enabled: false, host: '', port: 1344, service: 'omsscan',
  timeout: 120,          // seconds without hearing from the ICAP server
  failClosed: true,      // refuse the upload when it cannot be scanned
  tls: false,            // ICAPS: the same protocol inside TLS
  tlsVerify: true,       // check the scanner's certificate
};

function cleanIcap(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const out = { ...ICAP_DEFAULTS };
  const bad = (m) => { const e = new Error(m); e.status = 400; throw e; };

  if ('host' in r) {
    const host = String(r.host ?? '').trim();
    // A hostname, IPv4 or IPv6 literal. No scheme, port or path: those have
    // their own fields, and a pasted icap:// URL should say so, not half-work.
    if (host && !/^[A-Za-z0-9._:-]{1,253}$/.test(host)) bad('Host must be a name or IP address, without icap:// or a port');
    out.host = host;
  }
  if ('port' in r) {
    const port = Number(r.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) bad('Port must be a number from 1 to 65535');
    out.port = port;
  }
  if ('service' in r) {
    const service = String(r.service ?? '').trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(service)) bad('Service must be one word of letters, digits, . _ or -');
    out.service = service;
  }
  if ('timeout' in r) {
    const t = Number(r.timeout);
    if (!Number.isInteger(t) || t < 5 || t > 3600) bad('Timeout must be 5 to 3600 seconds');
    out.timeout = t;
  }
  if ('failClosed' in r) out.failClosed = r.failClosed === true;
  if ('tls' in r) out.tls = r.tls === true;
  if ('tlsVerify' in r) out.tlsVerify = r.tlsVerify !== false;
  if ('enabled' in r) out.enabled = r.enabled === true;
  if (out.enabled && !out.host) bad('Enter the ICAP server before turning scanning on');
  return out;
}

let settings = { icap: { ...ICAP_DEFAULTS } };
try {
  settings.icap = cleanIcap(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).icap);
} catch (err) {
  if (err.code !== 'ENOENT') console.log(`ignoring ${SETTINGS_FILE}: ${err.message}`);
}

async function saveSettings(next) {
  // Temp and rename, as with uploads: a crash mid-write must not leave half a
  // JSON file that silently turns scanning off at the next start.
  const tmp = SETTINGS_FILE + '.tmp';
  try {
    await fsp.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    await fsp.rename(tmp, SETTINGS_FILE);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (['EROFS', 'EACCES', 'EPERM', 'ENOENT'].includes(err.code)) {
      throw new Error(`Could not save settings to ${SETTINGS_FILE} (${err.code}). ` +
        'Point SETTINGS_FILE at a folder this service can write to.');
    }
    throw err;
  }
  settings = next;
}

// --- activity log ----------------------------------------------------------
// An append-only record of what happened, when, and from where: one JSON line
// per event in activity.log beside settings.json. It is a record, not
// authentication: the address is whatever the socket says, which behind a
// proxy is the proxy.
//
// Rotation is a single step: past the size limit, activity.log becomes
// activity.log.1 (replacing any older one) and a new file starts. Writes are
// synchronous: a line is tiny, and it keeps order and rotation simple.
const ACTIVITY_ON = String(process.env.ACTIVITY_LOG || '').toLowerCase() !== 'off';
const ACTIVITY_FILE = path.join(path.dirname(SETTINGS_FILE), 'activity.log');
const ACTIVITY_MAX = Number(process.env.ACTIVITY_LOG_MAX_BYTES) || 10 * 1024 * 1024;

const TRUST_PROXY = String(process.env.TRUST_PROXY || '').toLowerCase() === 'on';
// Only for tests: a small chunk makes lines cross chunk boundaries.
const CHUNK = Number(process.env.ACTIVITY_READ_CHUNK) || 64 * 1024;

// Where an event happened, relative to what is served: never a host path.
const relPath = (full) => '/' + path.relative(ROOT, full).split(path.sep).join('/');

let activityWarned = false;
function logActivity(req, action, fields = {}) {
  if (!ACTIVITY_ON) return;
  try {
    const peer = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);
    // Only with TRUST_PROXY on. The right-most X-Forwarded-For entry is the
    // one the trusted proxy appended, the address it saw; everything to its
    // left was supplied by the client and can say anything. This trusts a
    // single proxy. A missing or malformed entry falls back to the socket
    // address and is flagged, rather than logging text the client chose.
    let who = { ip: peer };
    if (TRUST_PROXY) {
      const last = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
      who = net.isIP(last) ? { ip: last, peer } : { ip: peer, peer, fwd_invalid: true };
    }
    const line = JSON.stringify({ ts: new Date().toISOString(), ...who, ua, action, ...fields }) + '\n';
    try {
      if (fs.statSync(ACTIVITY_FILE).size >= ACTIVITY_MAX) fs.renameSync(ACTIVITY_FILE, ACTIVITY_FILE + '.1');
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    fs.mkdirSync(path.dirname(ACTIVITY_FILE), { recursive: true });
    fs.appendFileSync(ACTIVITY_FILE, line, { mode: 0o600 });
  } catch (err) {
    // The log must never take a request down with it.
    if (!activityWarned) {
      activityWarned = true;
      console.error(`activity log: cannot write ${ACTIVITY_FILE} (${err.code || err.message}); further failures are not reported`);
    }
  }
}

const ACTIVITY_TYPES = {
  all: null,
  uploads: ['upload', 'upload_folder'],
  downloads: ['download', 'download_zip'],
  changes: ['delete', 'rename', 'mkdir'],
  blocked: ['upload_blocked', 'upload_scan_error'],
  settings: ['settings'],
};

// Newest first, paged. The cursor is "<file>:<offset>:<inode>": `file` is 0
// for activity.log and 1 for activity.log.1, `offset` is the byte where the
// last returned line starts, and the next page is everything before it. The
// inode lets a cursor survive a rotation between pages: the file it named
// is found again, as .1, instead of the offset being applied to a new file.
// Lines are only ever appended, so an offset never moves within a file.
//
// Files are read backwards from the end in CHUNK-sized pieces and reading
// stops once a page and one more matching line are in hand, so a page costs
// about a chunk however big the log is.
function* linesBackward(fd, end) {
  let tail = Buffer.alloc(0), pos = end;       // tail holds the bytes [pos, pos + tail.length)
  for (;;) {
    const i = tail.length >= 2 ? tail.lastIndexOf(10, tail.length - 2) : -1;
    if (i !== -1) {
      yield { start: pos + i + 1, text: tail.subarray(i + 1) };
      tail = tail.subarray(0, i + 1);
    } else if (pos > 0) {
      const from = Math.max(0, pos - CHUNK), buf = Buffer.alloc(pos - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      tail = Buffer.concat([buf, tail]); pos = from;
    } else {
      if (tail.length) yield { start: 0, text: tail };
      return;
    }
  }
}

function readActivity(types, limit, before) {
  const fds = [ACTIVITY_FILE, ACTIVITY_FILE + '.1'].map((f) => {
    try { const fd = fs.openSync(f, 'r'); const st = fs.fstatSync(fd); return { fd, ino: String(st.ino), size: st.size }; }
    catch { return null; }
  });
  try {
    let startFile = 0, startOff = Infinity;
    if (before) {
      const [f, o, ino] = String(before).split(':');
      const hit = fds.findIndex((x) => x && x.ino === ino);
      if (!/^[01]$/.test(f) || !/^\d+$/.test(o) || hit === -1) return { items: [], next: null };
      startFile = hit; startOff = Number(o);
    }
    const items = [];
    for (let fi = startFile; fi < 2; fi++) {
      const x = fds[fi];
      if (!x) continue;
      for (const { start, text } of linesBackward(x.fd, fi === startFile ? Math.min(startOff, x.size) : x.size)) {
        let e;
        try { e = JSON.parse(text.toString('utf8')); } catch { e = null; }
        if (!e || (types && !types.includes(e.action))) continue;
        items.push({ e, cursor: `${fi}:${start}:${x.ino}` });
        // One past the page: proof that there is more, so "next" is never a
        // cursor to an empty page.
        if (items.length > limit) {
          return { items: items.slice(0, limit).map((i) => i.e), next: items[limit - 1].cursor };
        }
      }
    }
    return { items: items.map((i) => i.e), next: null };
  } finally {
    for (const x of fds) if (x) fs.closeSync(x.fd);
  }
}

// A refused request, logged as the action it tried. The path is what the
// client asked for, shortened; it is never resolved to a host path.
function refuse(req, res, action, code, error, fields = {}, reason = error) {
  const safeFields = {};
  for (const [k, v] of Object.entries(fields)) safeFields[k] = redactId(v);
  logActivity(req, action, { ...safeFields, result: 'rejected', reason });
  return json(res, code, { error });
}
// Redacted before it is cut, so the cut can never leave an id without its suffix.
const asked = (v) => typeof v === 'string' ? redactId(v).slice(0, 300) : undefined;

// --- ICAP ------------------------------------------------------------------
// A minimal RFC 3507 client: one REQMOD per file, the file sent as the body of
// a PUT so the scanner sees a name and the bytes. It streams from disk in
// chunks, so a large file is never held in memory, and it stops reading the
// reply at the end of the ICAP headers, because a block page follows them and
// nothing here needs it.

// What the scanner says about its own health rather than about the file.
// These are not verdicts: whether they stop an upload is the failClosed choice.
const SCANNER_FAULT = /licen[sc]e|unavailable|not available|not ready|failed to scan|scan fail|timed? ?out|no engine|error/i;

// tlsVerify off accepts any certificate: the link is encrypted but the
// scanner is not authenticated. On, a private or self-signed certificate is
// trusted by pointing NODE_EXTRA_CA_CERTS at its CA file.
const icapConnect = (cfg) => cfg.tls
  ? tls.connect({ host: cfg.host, port: cfg.port, rejectUnauthorized: cfg.tlsVerify })
  : net.connect({ host: cfg.host, port: cfg.port });
const icapReady = (cfg) => cfg.tls ? 'secureConnect' : 'connect';

// Why a TLS connection failed, said so a person can fix it. Node and OpenSSL
// give codes; these are the ones a scanner setup actually runs into.
const TRUST_FIX = 'Set NODE_EXTRA_CA_CERTS to the CA file, or untick "Verify the certificate"';
function tlsReason(e, cfg) {
  const c = e.code || '', who = `${cfg.host}:${cfg.port}`;
  const day = (d) => d ? new Date(d).toISOString().slice(0, 10) : 'an unknown date';
  if (c === 'CERT_HAS_EXPIRED') return `the certificate of ${who} has expired. Renew it on the scanner`;
  if (c === 'CERT_NOT_YET_VALID') return `the certificate of ${who} is not valid yet. Check the clocks on both machines`;
  // Checked before the certificate codes below, which these also match.
  if (/CERTIFICATE_REQUIRED|HANDSHAKE_FAILURE/.test(c + e.message)) {
    return `${who} refused the TLS handshake: it wants a client certificate, or has no cipher in common`;
  }
  if (c === 'DEPTH_ZERO_SELF_SIGNED_CERT' || c === 'SELF_SIGNED_CERT_IN_CHAIN') {
    return `the certificate of ${who} is self-signed. ${TRUST_FIX}`;
  }
  if (/^UNABLE_TO_(GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE)/.test(c)) {
    return `the certificate of ${who} is issued by a CA this server does not trust. ${TRUST_FIX}`;
  }
  if (c === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    const names = (e.cert?.subjectaltname || e.cert?.subject?.CN || '').replace(/(DNS|IP Address):/g, '');
    return `the certificate of ${who} is for ${names || 'another name'}, not ${cfg.host}. ` +
      'Enter one of those names as Server';
  }
  if (c === 'CERT_REVOKED') return `the certificate of ${who} has been revoked`;
  if (/CERT|SIGNATURE/.test(c)) return `the certificate of ${who} was rejected (${c}). ${TRUST_FIX}`;
  if (/WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG|HTTP_REQUEST/.test(c + e.message)) {
    return `${who} did not answer with TLS. It looks like a plain ICAP port: untick "Use TLS" or use the ICAPS port`;
  }
  if (/PROTOCOL_VERSION|UNSUPPORTED_PROTOCOL/.test(c + e.message)) {
    return `${who} and this server have no TLS version in common. The scanner needs TLS 1.2 or later`;
  }
  if (c === 'ECONNRESET' || c === 'EPROTO') return `${who} dropped the connection during the TLS handshake`;
  return null;
}

function icapError(e, cfg) {
  if (e.code === 'ECONNREFUSED') return `${cfg.host}:${cfg.port} refused the connection`;
  if (e.code === 'ENOTFOUND') return `cannot resolve ${cfg.host}`;
  const t = cfg.tls && tlsReason(e, cfg);
  return t ? `TLS: ${t}` : e.message;
}

// A plain ICAP port given TLS says nothing back: it waits for a request.
// An ICAPS port given plain ICAP hangs up, because the request is not TLS.
const closed = (cfg) => 'the ICAP server closed the connection' +
  (cfg.tls ? '' : '. If it expects TLS, tick "Use TLS (ICAPS)"');
const silent = (cfg) => `no answer from ${cfg.host}:${cfg.port}` +
  (cfg.tls ? '. If this is a plain ICAP port, untick "Use TLS"' : '');

function readIcapHead(text) {
  const [status, ...lines] = text.split('\r\n');
  const code = Number(status.split(' ')[1]);
  const h = {};
  for (const l of lines) {
    const i = l.indexOf(':');
    if (i > 0) h[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  return { code, status, h };
}

function judge({ code, status, h }) {
  if (code === 204) return { verdict: 'clean' };
  if (code !== 200 && code !== 201) return { verdict: 'error', detail: status || 'unreadable ICAP reply' };

  // For a request modification, being answered with a *response* means the
  // scanner refused to pass the request on: the file is blocked.
  const refused = /^blocked$/i.test(h['x-response-info'] || '') || /res-hdr=/.test(h.encapsulated || '');
  if (!refused) return { verdict: 'clean' };

  const reason = h['x-response-desc'] || 'blocked by the scanner';
  const found = h['x-infection-found'] || h['x-violations-found'] || h['x-virus-id'] || '';
  const threat = (found.match(/Threat=([^;]+)/i) || [])[1]?.trim() || (found && !found.includes('=') ? found : '');
  if (SCANNER_FAULT.test(reason) && !threat) return { verdict: 'error', detail: reason };
  return { verdict: 'blocked', reason, threat };
}

// source: { size, stream() }. Resolves, never rejects: every failure is an
// 'error' verdict with something a person can act on.
async function icapScan(source, name, cfg) {
  const sock = icapConnect(cfg);
  sock.setTimeout(cfg.timeout * 1000);
  const ac = new AbortController();
  let finish;
  const answer = new Promise((resolve) => { finish = resolve; });
  const fault = (detail) => finish({ verdict: 'error', detail });

  let head = Buffer.alloc(0);
  sock.on('data', (c) => {
    head = Buffer.concat([head, c]);
    const end = head.indexOf('\r\n\r\n');
    if (end !== -1) finish(judge(readIcapHead(head.subarray(0, end).toString('latin1'))));
    else if (head.length > 64 * 1024) fault('unreadable ICAP reply');
  });
  sock.on('timeout', () => fault(`${silent(cfg)} (waited ${cfg.timeout}s)`));
  sock.on('error', (e) => fault(icapError(e, cfg)));
  sock.on('close', () => fault(closed(cfg)));

  (async () => {
    try {
      await once(sock, icapReady(cfg), { signal: ac.signal });
      const put = async (b) => { if (!sock.write(b)) await once(sock, 'drain', { signal: ac.signal }); };

      const http = `PUT /${encodeURIComponent(name)} HTTP/1.1\r\nHost: pigeondrop\r\n` +
        `Content-Disposition: attachment; filename="${name.replace(/[^\x20-\x7E]|["\\]/g, '_')}"\r\n` +
        `Content-Type: application/octet-stream\r\nContent-Length: ${source.size}\r\n\r\n`;
      await put(`REQMOD icap://${cfg.host}:${cfg.port}/${cfg.service} ICAP/1.0\r\n` +
        `Host: ${cfg.host}\r\nAllow: 204\r\n` +
        `Encapsulated: req-hdr=0, req-body=${Buffer.byteLength(http)}\r\n\r\n${http}`);

      for await (const c of source.stream()) {
        if (ac.signal.aborted) return;
        await put(`${c.length.toString(16)}\r\n`);
        await put(c);
        await put('\r\n');
      }
      await put('0\r\n\r\n');
    } catch {
      // A scanner that decides early (a block, say) may close while the body
      // is still going out. Its answer, if there is one, is already in hand.
    }
  })();

  const result = await answer;
  ac.abort();
  sock.destroy();
  return result;
}

const scanFile = async (full, name, cfg) =>
  icapScan({ size: (await fsp.stat(full)).size, stream: () => fs.createReadStream(full) }, name, cfg);

// What "Test connection" does: ask what the server is (OPTIONS), then push a
// few harmless bytes through a real scan. OPTIONS alone would report a server
// that answers but cannot scan, which is exactly the state worth catching.
async function icapTest(cfg) {
  const t0 = Date.now();
  const options = await new Promise((resolve) => {
    const sock = icapConnect(cfg);
    let buf = '';
    const end = (r) => { sock.destroy(); resolve(r); };
    sock.setTimeout(8000, () => end({ error: silent(cfg) }));
    sock.on('error', (e) => end({ error: icapError(e, cfg) }));
    sock.on(icapReady(cfg), () => sock.write(`OPTIONS icap://${cfg.host}:${cfg.port}/${cfg.service} ICAP/1.0\r\nHost: ${cfg.host}\r\n\r\n`));
    sock.on('data', (c) => {
      buf += c.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        const { code, status, h } = readIcapHead(buf.slice(0, buf.indexOf('\r\n\r\n')));
        end(code === 200 ? { server: h.service || h['server'] || 'ICAP server', methods: h.methods || '' }
                         : { error: status });
      }
    });
    sock.on('close', () => end({ error: closed(cfg) }));
  });
  if (options.error) return { ok: false, error: options.error };

  const sample = Buffer.from('pigeondrop connection test\n');
  const scan = await icapScan({ size: sample.length, stream: () => Readable.from([sample]) },
                              'pigeondrop-test.txt', { ...cfg, timeout: 20 });
  const ms = Date.now() - t0;
  if (scan.verdict === 'clean') return { ok: true, server: options.server, methods: options.methods, ms };
  return {
    ok: false, server: options.server, ms,
    error: scan.verdict === 'error' ? `${options.server} answers but cannot scan: ${scan.detail}`
      : `${options.server} blocked the test file: ${scan.reason}`,
  };
}

// --- handlers --------------------------------------------------------------
async function list(dir) {
  const full = safe(dir);
  if (!full) return null;
  const entries = await fsp.readdir(full, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || isPartialName(e.name)) continue;
    let st;
    try { st = await fsp.stat(path.join(full, e.name)); } catch { continue; }
    out.push({
      name: e.name,
      dir: e.isDirectory(),
      size: e.isDirectory() ? null : st.size,
      mtime: st.mtimeMs,
    });
  }
  // Directories first, then name order — the arrangement a person scanning a
  // list expects, rather than whatever readdir happened to return.
  out.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  return out;
}

// "file.tar.gz" -> ["file", ".tar.gz"], so a suffixed copy keeps the whole
// extension rather than becoming "file.tar (2).gz".
function splitName(name) {
  const m = name.match(/^(.+?)((?:\.tar)?\.[^.]+)$/);
  return m ? [m[1], m[2]] : [name, ''];
}

function freeName(dir, name) {
  const [base, ext] = splitName(name);
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
  return `${base} (${Date.now()})${ext}`;
}

// --- resumable uploads -----------------------------------------------------
// An upload with an id is written to <name>.<id>.part beside its target, with
// a small JSON sidecar describing it. A dropped connection leaves both in
// place; the client asks (HEAD) how much arrived and sends the rest from there.
// The scan and the rename happen once, on the whole file, when the last byte
// is in. The id is a bearer secret: it never goes in the log or an error body.
const partials = new Map();      // id -> { id, dir, name, part, json, meta, ready }
const active = new Map();        // id -> { req, closed }: the one request writing that .part
const finishing = new Map();     // id -> Promise<{ status, body }>: the one scan-and-rename
const results = new Map();       // id -> { path, size, lastModified, status, body, at }
// Tests only, read once at startup: PIGEONDROP_TEST_RESULT_KEEP_MS=<ms> shortens the
// window; inert unless a well-formed positive integer.
const RESULT_KEEP_MS = /^[1-9]\d{0,9}$/.test(process.env.PIGEONDROP_TEST_RESULT_KEEP_MS || '')
  ? Number(process.env.PIGEONDROP_TEST_RESULT_KEEP_MS) : 10 * 60 * 1000;
const sidecarChain = new Map();  // id -> Promise: sidecar writes for one id never overlap
const locks = new Map();         // id -> Promise: one request at a time decides who writes

function pruneResults() {
  const cutoff = Date.now() - RESULT_KEEP_MS;
  for (const [id, r] of results) if (r.at < cutoff) results.delete(id);
}

// writeSidecar uses a single temp name per file, so writes for an id queue up.
// A write queued behind a removal is skipped rather than recreating the file.
function saveMeta(e) {
  const prev = sidecarChain.get(e.id) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => {
    if (partials.get(e.id) === e) return writeSidecar(e.json, { ...e.meta });
  });
  sidecarChain.set(e.id, next);
  next.catch(() => {}).then(() => { if (sidecarChain.get(e.id) === next) sidecarChain.delete(e.id); });
  return next;
}

async function dropEntry(e, { part = true } = {}) {
  partials.delete(e.id);
  await sidecarChain.get(e.id)?.catch(() => {});
  if (part) await fsp.rm(e.part, { force: true });
  await fsp.rm(e.json, { force: true });
  await fsp.rm(e.json + '.tmp', { force: true });
}

// First PUTs are admitted one at a time (a promise chain, no I/O but eviction).
let admitChain = Promise.resolve();
function admit(fn) {
  const p = admitChain.then(fn);
  admitChain = p.catch(() => {});
  return p;
}

// Frees one slot at the cap by removing the oldest partial that has been idle
// for PARTIAL_EVICT_IDLE_MS and that no live request owns (not receiving, not
// scanning, lock free). Removal takes that upload's lock and looks again, as
// the sweep does: a resume that arrived since the pick wins. `tried` holds
// entries already passed over, so a lost race is not retried forever.
// Answers whether a slot was freed.
async function evictIdle(tried) {
  const busy = (id) => active.has(id) || finishing.has(id) || locks.has(id);
  for (;;) {
    const c = pickEvictable(partials, Date.now(), PARTIAL_EVICT_IDLE_MS, busy, tried);
    if (!c) return false;
    tried.add(c.id);
    const gone = await withLock(c.id, async () => {
      const now = Date.now();
      if (partials.get(c.id) !== c || active.has(c.id) || finishing.has(c.id)
          || now - Math.min(c.meta.lastActivity, now) < PARTIAL_EVICT_IDLE_MS) return false;
      try { await dropEntry(c); } catch (err) { partials.set(c.id, c); throw err; }
      return true;
    }).catch(() => false);
    if (gone) { console.log(`evicted idle partial upload: ${c.meta.path}`); return true; }
  }
}

// Bytes the other open partials are still owed: each one's sidecar size less
// what its .part holds right now (one stat per partial, at most PARTIAL_MAX).
// A scan in progress already has every byte; a .part not created yet holds 0.
async function promisedBytes(selfId) {
  const items = await Promise.all([...partials.values()].filter((o) => o.id !== selfId).map(async (o) => {
    const size = o.meta.size;
    if (finishing.has(o.id)) return { size, held: size };
    try { return { size, held: (await fsp.stat(o.part)).size }; }
    catch { return { size, held: 0 }; }
  }));
  return outstandingBytes(items);
}

async function withLock(id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  let release;
  const tail = prev.then(() => new Promise((r) => { release = r; }));
  locks.set(id, tail);
  await prev;
  try { return await fn(); }
  finally { release(); if (locks.get(id) === tail) locks.delete(id); }
}

// HEAD /api/upload/<path>?id=&size=&lastModified=: how many bytes are held.
// Every kind of mismatch is the same empty 404, so it tells a guesser nothing.
async function uploadHead(req, res, rel, q, checked = null) {
  const end = (code, headers = {}) => { res.writeHead(code, { 'cache-control': 'no-store', ...headers }); res.end(); };
  const full = checked || safe(rel);
  pruneResults();
  const e = q.id && partials.get(q.id);
  const state = (v) => ({ 'x-upload-state': v });
  if (q.id && full) {
    // Finished already: say so, so a lost answer is not followed by a second copy.
    // A stored result wins over a partial that is still being cleaned up.
    const done = results.get(q.id);
    if (done && done.path === relPath(full) && done.size === q.size && done.lastModified === q.lastModified) {
      return end(200, { 'x-upload-offset': String(done.size), ...state('saved') });
    }
  }
  if (!e || !full) return end(404);
  await e.ready.catch(() => {});
  if (partials.get(q.id) !== e || e.meta.path !== relPath(full)
      || e.meta.size !== q.size || e.meta.lastModified !== q.lastModified) return end(404);
  try {
    const fin = finishing.has(e.id);
    const held = fin ? e.meta.size : (await fsp.stat(e.part)).size;
    // All bytes held but the finish not started is still open: the next PUT starts it.
    end(200, { 'x-upload-offset': String(held), ...state(fin ? 'scanning' : 'open') });
  } catch { end(404); }
}

async function resumable(req, res, full, name, q) {
  const { id, size, lastModified } = q;
  const offset = q.offset ?? 0;
  const where = relPath(full);
  const deny = (code, body, reason) => {
    logActivity(req, 'upload', { path: redactId(where), result: 'rejected', reason });
    if (code === 507) { req.resume(); return json(res, code, body); }
    return replyAndClose(req, res, code, body);
  };
  const send = (r) => { if (!res.destroyed) json(res, r.status, r.body); };
  pruneResults();
  try {
    const plan = await withLock(id, async () => {
      let entry = partials.get(id);
      let fresh = false;

      // A finished upload (same id, path, size and lastModified, inside the
      // result window) gets its stored result: for the result request
      // (offset = size) and for a repeat from the start. Nothing is rescanned
      // or written, and a repeat's body is not read in full.
      const done = results.get(id);
      if (done && done.path === where && done.size === size && done.lastModified === lastModified) {
        if (offset === size) return { reply: { status: done.status, body: done.body } };
        if (offset === 0) return { repeat: { status: done.status, body: done.body } };
      }

      if (!entry) {
        if (q.offset) return { deny: [404, { error: 'unknown upload' }, 'unknown upload'] };

        // First PUT of this id: today's checks, then reserve a place for it.
        if (fs.existsSync(full) && q.mode !== 'replace' && q.mode !== 'keep') {
          return { deny: [409, { error: 'exists', name }, 'exists'] };
        }
        const cl = req.headers['content-length'];
        if (cl === undefined) return { deny: [411, { error: 'length required' }, 'length required'] };
        if (!/^[0-9]{1,16}$/.test(cl) || Number(cl) !== size) return { deny: [400, { error: 'content length does not match size' }, 'bad content length'] };
        const dir = path.dirname(full), now = Date.now();
        entry = {
          id, dir, name, part: path.join(dir, partName(name, id)), json: path.join(dir, sidecarName(name, id)),
          meta: { v: 1, id, path: where, name, size, lastModified,
                  mode: q.mode === 'keep' || q.mode === 'replace' ? q.mode : null,
                  created: now, lastActivity: now, resumes: 0, state: 'open' },
        };
        const e = entry;
        // Admission is one at a time: the cap check, any eviction and the
        // registration happen together, so two first PUTs at the cap neither
        // evict the same entry nor both slip in. Registered before anything
        // else is awaited, so the cap counts it and a second request for the
        // same id waits for it instead of racing it.
        const full429 = await admit(async () => {
          const tried = new Set();
          while (partials.size >= PARTIAL_MAX) {
            if (!(await evictIdle(tried))) return true;
          }
          partials.set(id, e);
          e.ready = (async () => {
            let made = false;           // only what this request created is ever removed
            try {
              try {
                const st = await fsp.statfs(await nearest(dir));
                const free = TEST_FREE_BYTES === null ? Number(st.bavail) * Number(st.bsize) : TEST_FREE_BYTES;
                if (!enoughSpace(free, size, await promisedBytes(id))) { const err = new Error('space'); err.space = true; throw err; }
              } catch (err) { if (err.space) throw err; }
              try { await fsp.mkdir(dir, { recursive: true }); }
              catch (err) { if (err.code === 'EEXIST' || err.code === 'ENOTDIR') err.badPath = true; throw err; }
              await (await fsp.open(e.part, 'wx')).close();
              made = true;
              await writeSidecar(e.json, { ...e.meta });
            } catch (err) {
              partials.delete(id);
              if (made) {
                await fsp.rm(e.part, { force: true }).catch(() => {});
                await fsp.rm(e.json, { force: true }).catch(() => {});
              }
              if (err.code === 'EEXIST' && !err.badPath) err.taken = true;
              throw err;
            }
          })();
          e.ready.catch(() => {});
          return false;
        });
        if (full429) {
          return { deny: [429, { error: 'too many unfinished uploads on this server; try again later' }, 'too many partial uploads'] };
        }
        try { await e.ready; }
        catch (err) {
          if (err.taken) return { deny: [404, { error: 'unknown upload' }, 'unknown upload'] };
          if (err.badPath) return { deny: [400, { error: 'bad path' }, 'bad path'] };
          if (err.space) return { deny: [507, { error: 'not enough free disk space' }, 'not enough free disk space'] };
          throw err;
        }
        fresh = true;
      } else {
        await entry.ready.catch(() => {});
        if (partials.get(id) !== entry || entry.meta.path !== where) {
          return { deny: [404, { error: 'unknown upload' }, 'unknown upload'] };
        }
        // Takeover: a new request for an id replaces the old one, whose
        // connection may be half dead and not yet noticed.
        const prev = active.get(id);
        if (prev) { prev.req.destroy(); await prev.closed; }
      }

      const m = entry.meta;
      let held = 0;
      if (!fresh) {
        if (finishing.has(id)) held = m.size;
        else {
          try { held = (await fsp.stat(entry.part)).size; }
          catch (err) {
            if (err.code !== 'ENOENT') throw err;
            // The file is gone but the registry still names it: forget it.
            await dropEntry(entry, { part: false });
            return { deny: [404, { error: 'unknown upload' }, 'unknown upload'] };
          }
        }
        if (m.size !== size || m.lastModified !== lastModified) {
          return { deny: [409, { error: 'resume mismatch', held }, 'resume mismatch'] };
        }
        if (finishing.has(id)) {
          return offset === size ? { wait: finishing.get(id) }
            : { deny: [409, { error: 'resume mismatch', held }, 'resume mismatch'] };
        }
        if (offset !== held) return { deny: [409, { error: 'resume mismatch', held }, 'resume mismatch'] };
        const cl = req.headers['content-length'];
        if (cl === undefined) return { deny: [411, { error: 'length required' }, 'length required'] };
        if (!/^[0-9]{1,16}$/.test(cl) || Number(cl) !== size - offset) return { deny: [400, { error: 'content length does not match size' }, 'bad content length'] };
        if (size - offset > 0) m.resumes += 1;   // asking for the result again is not a resume
        m.lastActivity = Date.now();
        await saveMeta(entry);
      }

      if (size - offset === 0) return { finish: finalise(entry, req) };
      let resolveClosed;
      const rec = { req, closed: new Promise((r) => { resolveClosed = r; }), resolveClosed };
      active.set(id, rec);
      return { receive: entry, rec };
    });

    if (plan.deny) return deny(...plan.deny);
    if (plan.reply) { req.resume(); return send(plan.reply); }
    if (plan.repeat) {
      logActivity(req, 'upload', { path: redactId(where), result: 'rejected', reason: 'repeat of a finished upload' });
      return replyAndClose(req, res, plan.repeat.status, plan.repeat.body);
    }
    if (plan.wait || plan.finish) { req.resume(); return send(await (plan.wait || plan.finish)); }
    return await receive(req, res, plan.receive, plan.rec, offset, send);
  } catch {
    req.resume();
    if (!res.headersSent) json(res, 500, { error: 'upload failed' });
  }
}

// The deepest existing folder of a path: statfs needs one that exists.
async function nearest(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    try { await fsp.access(d); return d; } catch { if (d === ROOT || d === path.dirname(d)) return ROOT; }
  }
}

// An upload request that sends no body bytes for this long is cut; what arrived
// is kept, as with any dropped connection. There is no limit on the total time
// of a request, so a slow link can send a large file. UPLOAD_IDLE_MS is a
// tests-only setting, so the tests need not wait two minutes.
const UPLOAD_IDLE_MS = Number(process.env.UPLOAD_IDLE_MS) || 120e3;

// Tests only, read once at startup: PIGEONDROP_TEST_FREE_BYTES=<n> replaces the
// free space statfs reports in the first-PUT space check, so the tests need no
// nearly full disk. Only a plain non-negative integer counts; unset, empty or
// anything else is inert and the real figure is used.
const TEST_FREE_BYTES = /^\d{1,15}$/.test(process.env.PIGEONDROP_TEST_FREE_BYTES || '')
  ? Number(process.env.PIGEONDROP_TEST_FREE_BYTES) : null;

// A write that failed because the disk (or the quota) is full.
const diskFull = (err) => !!err && (err.code === 'ENOSPC' || err.code === 'EDQUOT');
const DISK_FULL = { error: 'not enough free disk space' };

// Tests only, read once at startup: make every upload write fail after N bytes
// of a request, so the tests need no real full or broken disk.
//   PIGEONDROP_TEST_ENOSPC_AFTER=<bytes>        fails with ENOSPC
//   PIGEONDROP_TEST_WRITE_ERROR=<CODE>:<bytes>  fails with that error code
// Unset, empty or malformed values are inert. In production testFault() returns
// null and the write path is untouched.
const TEST_FAULT = (() => {
  const n = Number(process.env.PIGEONDROP_TEST_ENOSPC_AFTER);
  if (process.env.PIGEONDROP_TEST_ENOSPC_AFTER && Number.isFinite(n) && n > 0) return { code: 'ENOSPC', after: n };
  const m = /^([A-Z][A-Z0-9]+):(\d+)$/.exec(process.env.PIGEONDROP_TEST_WRITE_ERROR || '');
  return m && Number(m[2]) > 0 ? { code: m[1], after: Number(m[2]) } : null;
})();
function testEnospc() {
  if (!TEST_FAULT) return null;
  let n = 0;
  return new Transform({
    transform(c, _e, cb) {
      if (n + c.length <= TEST_FAULT.after) { n += c.length; return cb(null, c); }
      const keep = Math.max(0, TEST_FAULT.after - n);
      n = TEST_FAULT.after;
      this.push(c.subarray(0, keep));
      cb(Object.assign(new Error('injected write error ' + TEST_FAULT.code), { code: TEST_FAULT.code }));
    },
  });
}

// Tests only, read once at startup: PIGEONDROP_TEST_REFUSED_STATS=1 prints
// "refused-read <bytes>" to stderr when a refused request's body is let go, so
// the tests can see how much of it the server read. Never carries a name or id.
const TEST_REFUSED_STATS = process.env.PIGEONDROP_TEST_REFUSED_STATS === '1';
const REFUSED_READ_MAX = 1024 * 1024;      // body bytes read and dropped after a refusal
const REFUSED_IDLE_MS = 2000;              // or this long without any

// Answers a refused request now, instead of after its body. The body is read
// and dropped, so the client can still read the answer.
// - A body that fits the cap (Content-Length known): normal keep-alive answer,
//   the body is discarded, and the connection stays usable for the next request.
// - Anything else (large or unknown length): read up to the cap or a short
//   idle; if the body still has not ended, half-close (FIN, not a reset that
//   could eat the answer) and destroy a moment later. A body that does end
//   first leaves the connection alone, as above. No Connection: close header:
//   Node would then reset the socket the moment the answer is flushed, before
//   a client that is still writing has read it.
function replyAndClose(req, res, code, body) {
  if (res.headersSent || res.destroyed) return;
  const cl = req.headers['content-length'];
  const small = /^[0-9]{1,16}$/.test(cl || '') && Number(cl) <= REFUSED_READ_MAX;
  json(res, code, body);
  if (req.complete) return;
  if (!req.socket || req.socket.destroyed) return;
  let n = 0, done = false;
  const stat = () => { if (TEST_REFUSED_STATS) console.error('refused-read ' + n); };
  // Its own timer, not req.setTimeout: Node swaps the socket's timer when the answer is sent.
  let idle;
  const bump = () => { clearTimeout(idle); if (!done) idle = setTimeout(small ? gone : finish, REFUSED_IDLE_MS); };
  const gone = () => { done = true; stat(); req.socket?.destroy(); };   // a small body that stalls
  const onData = (c) => { n += c.length; if (!small && n >= REFUSED_READ_MAX) finish(); else bump(); };
  const finish = () => {
    if (done) return; done = true; clearTimeout(idle);
    req.off('data', onData); req.pause();
    stat();
    if (small || req.complete) return;   // the body ended: the socket is clean, Node keeps it
    const end = () => {
      const sock = req.socket;
      if (!sock || sock.destroyed) return;
      sock.end();
      setTimeout(() => sock.destroy(), 1000).unref();
    };
    if (res.writableFinished) end(); else res.once('finish', end);
    setTimeout(() => req.socket?.destroy(), 5000).unref();   // a client that never reads the answer
  };
  req.on('data', onData);
  req.once('end', finish);
  req.once('close', () => { if (!done) { done = true; clearTimeout(idle); stat(); } });
  req.resume();                     // a paused request (readBody's 413) does not flow by itself
  bump();
}

// After a refusal that stops reading the body (507, 413): read and discard the
// rest so the answer can be read, but never for longer than the idle limit
// without bytes, and not at all for a body that is already over.
function drain(req, res) {
  req.resume();
  if (req.complete) return;
  const arm = () => { if (!req.complete) req.setTimeout(UPLOAD_IDLE_MS, () => req.destroy()); };
  arm();
  res.once('finish', arm);           // Node swaps in its keep-alive timer when the answer is sent
  // If the answer already went out, the socket is idle between requests:
  // give it back Node's keep-alive timer rather than no timer at all.
  req.once('end', () => {
    // Not if the socket already serves a newer (pipelined) request.
    const cur = req.socket?._httpMessage;
    if (res.writableFinished && !res.destroyed && (!cur || cur === res)) req.socket?.setTimeout(server.keepAliveTimeout);
    else req.setTimeout(0);
  });
}

// A write failed for another reason: say so, then close the connection, with
// its unread body, instead of leaving it open for ever.
function failAndClose(req, res, body) {
  if (!res.headersSent && !res.destroyed) {
    res.setHeader('connection', 'close');
    json(res, 500, body);
  }
  const close = () => req.destroy();
  if (res.writableFinished || res.destroyed) close(); else res.once('finish', close);
  setTimeout(close, 5000).unref();   // a client that never reads the answer
}

// Cuts the request if the body stalls. Only armed while the server is waiting
// for body bytes: call the returned function once the body has ended, so a
// long scan afterwards is never mistaken for silence.
function watchIdle(req) {
  req.setTimeout(UPLOAD_IDLE_MS, () => req.destroy());
  return () => req.setTimeout(0);
}

// Appends the body to the .part. It never truncates, and never writes more
// than the file still lacks. A failed or dropped request keeps what arrived.
async function receive(req, res, entry, rec, offset, send) {
  const { id, meta } = entry;
  entry.verdict = null;              // the bytes are about to change: no old verdict applies
  const room = meta.size - offset;
  let got = 0, over = false;
  const count = new Transform({
    transform(c, _e, cb) {
      got += c.length;
      if (got > room) { over = true; return cb(new Error('too many bytes')); }
      cb(null, c);
    },
  });
  const ws = fs.createWriteStream(entry.part, { flags: 'a' });
  const wsClosed = new Promise((r) => ws.once('close', r));
  let failed = null;
  // The request is piped by hand, not through pipeline(): pipeline would tear
  // the request down on an error, and with it the socket the 413 must go to.
  req.on('close', () => { if (!req.complete) count.destroy(new Error('connection closed')); });
  if (req.destroyed && !req.complete) count.destroy(new Error('connection closed'));
  const bodyDone = watchIdle(req);
  req.pipe(count);
  const gate = testEnospc();
  try { await (gate ? pipeline(count, gate, ws) : pipeline(count, ws)); }
  catch (err) { failed = err; }
  await wsClosed;
  req.unpipe(count);
  bodyDone();

  try {
    if (active.get(id) === rec) active.delete(id);
    meta.lastActivity = Date.now();
    await saveMeta(entry).catch(() => {});
  } finally { rec.resolveClosed(); }

  if (over) { drain(req, res); logActivity(req, 'upload', { path: meta.path, result: 'rejected', reason: 'too much data' }); return json(res, 413, { error: 'too much data' }); }
  if (diskFull(failed)) {
    // What was written stays: the upload continues from it once there is room.
    drain(req, res);
    logActivity(req, 'upload', { path: meta.path, result: 'rejected', reason: DISK_FULL.error });
    return json(res, 507, DISK_FULL);
  }
  if (failed) {
    // The client is gone (or about to be): nothing to tell it, and what
    // arrived stays for the next try.
    if (failed.message !== 'connection closed') return failAndClose(req, res, { error: 'upload failed' });
    return;
  }
  send(await finalise(entry, req));
}

// Runs once per upload: scan the whole file, pick the final name, rename.
// Callers that arrive while it runs, or after, get the same answer.
function finalise(entry, req) {
  const existing = finishing.get(entry.id);
  if (existing) return existing;
  const p = (async () => {
    const { id, meta: m } = entry;
    try {
      m.state = 'finishing';
      m.lastActivity = Date.now();
      await saveMeta(entry);

      const cfg = settings.icap;
      let scan = 'off', note;
      let out = null;
      const resumed = m.resumes > 0 ? { resumed: m.resumes } : {};
      // The answer is stored before the entry is dropped, so at every await
      // either the entry, the running finalise or the stored result can be found.
      let cleanup = null;
      // Never publish a file that is not the size that was promised: the part
      // may have lost its start or its tail since the last request. Checked
      // before the scan, so a short part is never sent to the scanner.
      const sizeOf = async () => {
        try { return await fsp.stat(entry.part); }
        catch (err) {
          if (err.code !== 'ENOENT') throw err;
          return null;
        }
      };
      const mismatch = async (have) => {
        m.state = 'open';
        await saveMeta(entry).catch(() => {});
        return { status: 409, body: { error: 'resume mismatch', held: have } };
      };
      const before = await sizeOf();
      if (!before) {
        await dropEntry(entry, { part: false });
        return { status: 404, body: { error: 'unknown upload' } };
      }
      if (before.size !== m.size) return await mismatch(before.size);

      if (cfg.enabled) {
        // A clean (or skipped) verdict from an earlier try is reused while the
        // part is byte-for-byte the file it was given for: same size and mtime.
        const v = entry.verdict;
        if (v && v.scan === 'clean' && v.size === before.size && v.mtimeMs === before.mtimeMs) { scan = 'clean'; }
        else {
          entry.verdict = null;
          const r = await scanFile(entry.part, m.name, cfg);
          if (r.verdict === 'blocked') {
            cleanup = () => dropEntry(entry);
            logActivity(req, 'upload_blocked', { path: m.path, size: m.size, reason: r.reason,
              ...(r.threat ? { threat: r.threat } : {}), ...resumed });
            out = { status: 422, body: { error: 'blocked', reason: r.reason, threat: r.threat, name: m.name } };
          } else if (r.verdict === 'error') {
            logActivity(req, 'upload_scan_error', { path: m.path, size: m.size, reason: r.detail,
              result: cfg.failClosed ? 'rejected' : 'accepted', ...resumed });
            if (cfg.failClosed) {
              cleanup = () => dropEntry(entry);
              out = { status: 502, body: { error: 'scan failed', detail: r.detail, name: m.name } };
            } else { scan = 'skipped'; note = r.detail; }
          } else scan = 'clean';
          if (!out) {
            // The part may have changed while it was being scanned.
            const after = await sizeOf();
            if (!after) {
              await dropEntry(entry, { part: false });
              return { status: 404, body: { error: 'unknown upload' } };
            }
            if (after.size !== m.size) return await mismatch(after.size);
            // Only a clean verdict is kept: a skipped one means no scan happened,
            // and a retry must ask the scanner again under the current settings.
            if (scan === 'clean' && after.mtimeMs === before.mtimeMs) entry.verdict = { size: after.size, mtimeMs: after.mtimeMs, scan: 'clean' };
          }
        }
      }

      if (!out) {
        // The name is settled now, not when the upload began: somebody may
        // have created the file while it was arriving.
        let finalName = m.name, target = path.join(entry.dir, finalName);
        const exists = fs.existsSync(target);
        if (exists && m.mode === null) {
          cleanup = () => dropEntry(entry);
          logActivity(req, 'upload', { path: m.path, result: 'rejected', reason: 'exists' });
          out = { status: 409, body: { error: 'exists', name: m.name } };
        } else {
          if (exists && m.mode === 'keep') { finalName = freeName(entry.dir, m.name); target = path.join(entry.dir, finalName); }
          const replaced = m.mode === 'replace' && exists;
          await fsp.rename(entry.part, target);
          cleanup = () => dropEntry(entry, { part: false });
          const st = await fsp.stat(target);
          if (scan !== 'skipped') logActivity(req, 'upload', { path: relPath(target), size: st.size, result: scan, ...(replaced ? { replaced: true } : {}), ...resumed });
          out = { status: 200, body: { ok: true, name: finalName, size: st.size, scan, note } };
        }
      }
      results.set(id, { path: m.path, size: m.size, lastModified: m.lastModified, ...out, at: Date.now() });
      // The result is stored; a failed cleanup must not turn it into a 500.
      await cleanup().catch(() => {});
      return out;
    } catch {
      // Unexpected: keep the partial so a retry at offset=size runs this again.
      return { status: 500, body: { error: 'upload failed' } };
    }
  })();
  finishing.set(entry.id, p);
  p.then(() => { if (finishing.get(entry.id) === p) finishing.delete(entry.id); });
  return p;
}

// A folder upload names its own sub-folders, so the folders already on disk
// are checked too: a symlink that leads out of ROOT, or a file where a folder
// should be, would otherwise let mkdir and rename land somewhere else. Only the
// deepest folder that exists is resolved; the rest are created by the upload.
async function insideRoot(dirSegments) {
  try {
    const root = await fsp.realpath(ROOT);
    let cur = ROOT;
    for (const s of dirSegments) {
      const next = path.join(cur, s);
      let st;
      try { st = await fsp.lstat(next); }
      catch (err) { if (err.code === 'ENOENT') break; return false; }
      if (st.isSymbolicLink()) st = await fsp.stat(next);
      if (!st.isDirectory()) return false;
      cur = next;
    }
    const real = await fsp.realpath(cur);
    return real === root || real.startsWith(root + path.sep);
  } catch { return false; }
}

// PUT or HEAD /api/upload/<path>?folder=<run>&id=...: the path is read as it
// came on the wire and refused when anything in it is odd, never tidied up
// (new URL has already folded "..", so the raw request line is the source).
// The file must belong to the declared run and may be uploaded once in it.
async function folderUpload(req, res, url, rawPath, p) {
  const isHead = req.method === 'HEAD';
  const no = (error) => {
    if (isHead) { res.writeHead(400); return res.end(); }
    req.resume();
    return refuse(req, res, 'upload', 400, error, { path: asked(p.slice('/api/upload'.length)) });
  };
  const q = parseUploadQuery(url.searchParams);
  if (!q.ok) return no(q.error);
  if (!rawPath.startsWith('/api/upload/')) return no('bad path');
  const parsed = parseFolderPath(rawPath.slice('/api/upload'.length));
  if (!parsed.ok) return no(parsed.error);
  const { segments } = parsed;
  const checked = checkSegments(segments, FOLDER_CAPS);
  if (!checked.ok) return no(checked.error);
  if (!(await insideRoot(segments.slice(0, -1)))) return no('bad path');
  const full = path.join(ROOT, ...segments);
  if (isHead) return await uploadHead(req, res, null, q, full);

  const where = relPath(full);
  pruneResults();
  // An id the server already holds is a resume or a replay of a file the run
  // let in earlier, so it is not asked again. Only when resumable would treat it
  // so: same path, size and lastModified. Anything else starts a new upload.
  const same = (m) => m && m.path === where && m.size === q.size && m.lastModified === q.lastModified;
  if (!same(partials.get(q.id)?.meta) && !same(results.get(q.id))) {
    const err = folderRuns.allow(q.folder, where, Date.now());
    if (err) return no(err);
  }
  // In flight from here to the end, resumes and replays included, so the run
  // cannot be evicted under a long upload.
  folderRuns.begin(q.folder, Date.now());
  // Marked when resumable returns, which is after the scan and rename have
  // finished, so a client that left early (or an answer lost on the way) still
  // has its saved file counted as sent.
  try {
    return await resumable(req, res, full, path.basename(full), q);
  } finally {
    folderRuns.end(q.folder, Date.now());
    // Only a saved file (200) adds its size to the run's bytes; a blocked one
    // (422) is finished but holds nothing.
    const d = results.get(q.id);
    if (d && d.path === where && (d.status === 200 || d.status === 422)) folderRuns.finish(q.folder, where, d.status === 200 ? d.size : 0);
  }
}

// Checks a list of files before any is sent, creating nothing. With a folder
// id the files that can be sent are declared, so the upload route can tell
// which paths belong to the run.
async function folderCheck(req, res) {
  const body = await readJson(req, 1024 * 1024);
  const no = (error) => json(res, 400, { error });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return no('bad files');
  const { dir, files, mode, folder } = body;
  const base = typeof dir === 'string' || dir == null ? safe(dir || '/') : null;
  if (!base) return no('bad path');
  if (!Array.isArray(files) || !files.every((f) => Array.isArray(f) && f.every((s) => typeof s === 'string'))) return no('bad files');
  if (files.length > FOLDER_CAPS.maxFiles) return no('too many files in one folder upload');
  if (mode != null && mode !== 'replace') return no('bad mode');
  if (folder != null && !(typeof folder === 'string' && ID_RE.test(folder))) return no('bad folder');
  const dirSegments = path.relative(ROOT, base).split(path.sep).filter(Boolean);
  const out = [], declared = [];
  // A run is one folder: every file starts with the same first segment, which
  // together with dir is the destination its summary has to name.
  let dest = null;
  if (folder != null) {
    const top = files[0]?.[0];
    if (!top || !files.every((f) => f[0] === top)) return no('bad files');
    dest = relPath(path.join(base, top));
  }
  for (const f of files) {
    const segments = [...dirSegments, ...f];
    const checked = checkSegments(segments, FOLDER_CAPS);
    if (!checked.ok) { out.push({ status: 'refused', reason: checked.error }); continue; }
    if (!(await insideRoot(segments.slice(0, -1)))) { out.push({ status: 'refused', reason: 'bad path' }); continue; }
    const full = path.join(ROOT, ...segments);
    const status = fs.existsSync(full) ? 'exists' : 'ok';
    out.push({ status });
    declared.push(relPath(full));
  }
  // Nothing declarable means no run: it would only hold one of the slots.
  if (folder != null && declared.length) {
    const r = folderRuns.declare(folder, declared, Date.now(), dest);
    if (!r.ok) return r.error === BUSY ? json(res, 429, { error: r.error }) : no(r.error);
  }
  return json(res, 200, { files: out, maxDepth: FOLDER_CAPS.maxDepth, maxFiles: FOLDER_CAPS.maxFiles });
}

// The closing summary of a folder upload, written as one log line. The run id
// is only used to find the run and is never logged.
async function folderDone(req, res) {
  const body = await readJson(req);
  const no = () => refuse(req, res, 'upload_folder', 400, 'bad folder summary');
  if (!body || typeof body !== 'object' || Array.isArray(body)) return no();
  const { folder, dir, name } = body;
  if (!(typeof folder === 'string' && ID_RE.test(folder))) return no();
  const base = typeof dir === 'string' ? safe(dir) : null;
  const clean = safeName(name);
  if (!base || !clean || isPartialName(clean)) return no();
  const counts = {};
  for (const k of ['files', 'uploaded', 'blocked', 'skipped', 'failed', 'leftOut']) counts[k] = body[k];
  // The run knows its destination and how many bytes it saved; whatever the
  // body says about either is not used.
  const dest = relPath(path.join(base, clean));
  const closed = folderRuns.close(folder, counts, FOLDER_CAPS.maxFiles, dest);
  if (!closed.ok) return no();
  logActivity(req, 'upload_folder', { path: dest, ...counts, bytes: closed.bytes });
  return json(res, 200, { ok: true });
}

async function upload(req, res, rel, q) {
  const mode = q.mode;
  let full = safe(rel);
  if (!full || full === ROOT) { req.resume(); return refuse(req, res, 'upload', 400, 'bad path', { path: asked(rel) }); }
  let name = path.basename(full);
  if (!safeName(name)) { req.resume(); return refuse(req, res, 'upload', 400, 'bad filename', { path: relPath(full) }); }
  // Names that look like our own partial files would be swept as debris, or
  // collide with one; and a name needs room for the longest suffix we add.
  if (isPartialName(name) || /\.[0-9a-f]{32}$/i.test(name)) { req.resume(); return refuse(req, res, 'upload', 400, 'bad filename', { path: relPath(full) }); }
  if (nameTooLong(name)) { req.resume(); return refuse(req, res, 'upload', 400, 'file name too long', { path: relPath(full) }); }
  if (q.id) return resumable(req, res, full, name, q);

  await fsp.mkdir(path.dirname(full), { recursive: true });

  // Refuse rather than silently overwrite. The client asks and retries with
  // an explicit mode; a file manager that replaces without asking is the one
  // that loses somebody's work.
  if (fs.existsSync(full) && mode !== 'replace' && mode !== 'keep') {
    req.resume();                       // drain, or the socket hangs
    logActivity(req, 'upload', { path: relPath(full), result: 'rejected', reason: 'exists' });
    return json(res, 409, { error: 'exists', name });
  }
  const replaced = mode === 'replace' && fs.existsSync(full);
  if (fs.existsSync(full) && mode === 'keep') {
    name = freeName(path.dirname(full), name);
    full = path.join(path.dirname(full), name);
  }

  // Write to a temporary name and rename on success. An interrupted upload
  // then leaves nothing behind, instead of a truncated installer that looks
  // complete until someone runs it. Scanning slots in before the rename for
  // the same reason: a file under scrutiny is never visible under its name.
  const tmp = full + '.part';
  try {
    // Piped by hand: pipeline() would tear the request down on an error.
    const body = new PassThrough();
    req.on('close', () => { if (!req.complete) body.destroy(new Error('connection closed')); });
    if (req.destroyed && !req.complete) body.destroy(new Error('connection closed'));
    const bodyDone = watchIdle(req);
    req.pipe(body);
    const gate = testEnospc();
    try { await (gate ? pipeline(body, gate, fs.createWriteStream(tmp)) : pipeline(body, fs.createWriteStream(tmp))); }
    finally { req.unpipe(body); bodyDone(); }

    const cfg = settings.icap;
    let scan = 'off', note;
    if (cfg.enabled) {
      const r = await scanFile(tmp, name, cfg);
      if (r.verdict === 'blocked') {
        const size = (await fsp.stat(tmp).catch(() => null))?.size;
        await fsp.rm(tmp, { force: true });
        logActivity(req, 'upload_blocked', { path: relPath(full), size, reason: r.reason,
          ...(r.threat ? { threat: r.threat } : {}) });
        return json(res, 422, { error: 'blocked', reason: r.reason, threat: r.threat, name });
      }
      if (r.verdict === 'error') {
        const size = (await fsp.stat(tmp).catch(() => null))?.size;
        logActivity(req, 'upload_scan_error', { path: relPath(full), size, reason: r.detail,
          result: cfg.failClosed ? 'rejected' : 'accepted' });
        if (cfg.failClosed) {
          await fsp.rm(tmp, { force: true });
          return json(res, 502, { error: 'scan failed', detail: r.detail, name });
        }
        scan = 'skipped'; note = r.detail;
      } else scan = 'clean';
    }

    await fsp.rename(tmp, full);
    const st = await fsp.stat(full);
    // A file let through after a scanner fault already has its
    // upload_scan_error line; one line per event.
    if (scan !== 'skipped') logActivity(req, 'upload', { path: relPath(full), size: st.size, result: scan, ...(replaced ? { replaced: true } : {}) });
    json(res, 200, { ok: true, name, size: st.size, scan, note });
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    if (diskFull(err)) {
      drain(req, res);
      logActivity(req, 'upload', { path: relPath(full), result: 'rejected', reason: DISK_FULL.error });
      return json(res, 507, DISK_FULL);
    }
    failAndClose(req, res, { error: String(err.message || err) });
  }
}

// The file a read route was asked for, or how to refuse it. One place, so no
// two routes can answer the same path differently.
async function resolveFile(rel) {
  const full = safe(rel);
  if (!full) return { code: 400, error: 'bad path' };
  if (isPartialName(path.basename(full))) return { code: 404, error: 'not found' };
  let st;
  try { st = await fsp.stat(full); } catch { return { code: 404, error: 'not found' }; }
  if (st.isDirectory()) return { code: 400, error: 'is a directory' };
  return { full, st };
}

async function download(req, res, rel) {
  const { full, st, code, error } = await resolveFile(rel);
  if (code) return json(res, code, { error });
  // Logged when the response ends, so the line says whether it got there.
  let sent = 0;
  res.on('close', () => logActivity(req, 'download', { path: relPath(full), size: st.size,
    ...(res.writableFinished ? { result: 'completed' } : { result: 'aborted', sent }) }));
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': st.size,
    'content-disposition': `attachment; filename="${path.basename(full).replace(/"/g, '')}"`,
  });
  // Counted as it is handed to the response, the same point the zip counts at,
  // so a refused or slow client shows what was actually sent rather than what
  // was read from disk ahead of it.
  const count = new Transform({ transform(c, _e, cb) { sent += c.length; cb(null, c); } });
  // A client that goes away ends the pipeline with an error; headers are
  // already sent, so there is nothing to answer.
  await pipeline(fs.createReadStream(full), count, res).catch(() => {});
}

// --- quick look ------------------------------------------------------------
// Every answer on the view route, errors too: nothing it serves may run or be kept.
function viewHeaders(res) {
  res.setHeader('content-security-policy', "sandbox; default-src 'none'");
  res.setHeader('cache-control', 'no-store');
}

async function view(req, res, rel) {
  const { full, st, code, error } = await resolveFile(rel);
  if (code) return json(res, code, { error });
  // One line per preview, written when the response ends. An error answered
  // instead of a preview writes none.
  const kind = st.isFile() && viewKind(path.basename(full));
  let size = st.size, sent = kind?.kind === 'image' ? 0 : undefined;
  let truncated = false, refused = false, failed = false;
  const record = () => {
    if (failed) return;
    const outcome = refused ? { result: 'no_preview' }
      : res.writableFinished ? { result: 'completed' }
      : { result: 'aborted', ...(sent !== undefined && { sent }) };
    logActivity(req, 'view', { path: relPath(full), size, ...outcome, ...(truncated && { truncated }) });
  };
  // A client that left during the lookup has had its 'close' already.
  if (res.destroyed) return record();
  res.on('close', record);
  const noPreview = () => { refused = true; json(res, 415, { error: NO_PREVIEW }); };
  if (!kind) return noPreview();

  let handle;
  try {
    // Non-blocking, so a file swapped for a FIFO since the stat cannot hang the open.
    handle = await fsp.open(full, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const now = await handle.stat();
    if (!now.isFile()) return noPreview();
    size = now.size;

    if (kind.kind === 'text') {
      // One byte past the limit only says whether there is more.
      const buf = Buffer.allocUnsafe(VIEW_MAX + 1);
      let n = 0;
      while (n < buf.length) {
        const { bytesRead } = await handle.read(buf, n, buf.length - n, n);
        if (!bytesRead) break;
        n += bytesRead;
      }
      size = Math.max(size, n);
      const cut = n > VIEW_MAX;
      const shown = previewText(buf.subarray(0, Math.min(n, VIEW_MAX)), cut);
      if (!shown) return noPreview();
      truncated = cut;
      const body = Buffer.from(shown.text);
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8', 'content-length': body.length,
        'x-file-size': size, 'x-preview-truncated': String(cut),
        'x-preview-invalid-utf8': String(shown.invalid),
      });
      return res.end(body);
    }

    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (!imageMatches(kind.type, head.subarray(0, bytesRead))) return noPreview();
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': kind.type, 'content-length': size, 'x-file-size': size });
    // From the handle that was checked, not the path again. A file that shrank
    // must not end as if it were whole.
    const source = handle.createReadStream({ start: 0, end: size - 1 });
    const count = new Transform({
      transform(c, _e, cb) { sent += c.length; cb(null, c); },
      flush(cb) { cb(sent < size ? new Error('file shrank') : null); },
    });
    // The stream holds the handle open until it is destroyed.
    await pipeline(source, count, res).catch(() => res.destroy()).finally(() => source.destroy());
  } catch (err) {
    if (res.headersSent) return res.destroy();
    failed = true;
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return json(res, 404, { error: 'not found' });
    // Never the raw message: it names a path on this host.
    json(res, 500, { error: 'could not read the file' });
  } finally {
    await handle?.close().catch(() => {});
  }
}

// --- zip -------------------------------------------------------------------
// Folders and multi-file selections download as one zip, written by hand
// rather than by a library. The archive streams: each entry is deflated as it
// is read and its CRC and sizes follow in a data descriptor, so nothing is
// buffered or staged on disk and the download starts at once. ZIP64 fields
// appear only where a size or offset needs them, which keeps small archives
// readable by the oldest unzip and lets large ones pass 4 GB.

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
// zlib.crc32 is native but only from Node 20.15 / 22.2.
const crc32 = zlib.crc32 || ((buf, crc = 0) => {
  let c = ~crc;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return ~c >>> 0;
});

const U32 = 0xFFFFFFFF;

function dosTime(ms) {
  const d = new Date(Math.max(ms, 315532800000));      // zip time starts at 1980
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// Everything under the chosen items, as { full, name, dir, st }. Skips what
// the listing hides (dot-names), unfinished uploads (.part), and symlinks, so
// a link can neither pull in files from outside ROOT nor loop forever.
async function collect(full, name, out) {
  let st;
  try { st = await fsp.lstat(full); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    out.push({ full, name: name + '/', dir: true, st });
    let entries;
    try { entries = await fsp.readdir(full); } catch { return; }
    entries.sort((a, b) => a.localeCompare(b));
    for (const e of entries) {
      if (e.startsWith('.') || isPartialName(e)) continue;
      await collect(path.join(full, e), name + '/' + e, out);
    }
  } else if (st.isFile()) {
    out.push({ full, name, dir: false, st });
  }
}

async function zip(req, res, rels, filename) {
  const items = [];
  const asked = [];
  for (const rel of rels) {
    const full = safe(rel);
    if (!full || full === ROOT) return json(res, 400, { error: 'bad path' });
    if (isPartialName(path.basename(full))) continue;
    asked.push(relPath(full));
    await collect(full, path.basename(full), items);
  }
  if (!items.length) return json(res, 404, { error: 'nothing to download' });
  const total = items.reduce((n, it) => n + (it.dir ? 0 : it.st.size), 0);

  const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '');
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
  });

  // A closed tab must stop the work, not leave it deflating into nowhere.
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const { signal } = ac;

  let offset = 0;
  res.on('close', () => logActivity(req, 'download_zip', { paths: asked, size: total,
    ...(res.writableFinished ? { result: 'completed' } : { result: 'aborted', sent: offset }) }));
  const put = async (buf) => {
    offset += buf.length;
    if (!res.write(buf)) await once(res, 'drain', { signal });
  };

  const central = [];
  for (const it of items) {
    if (signal.aborted) return;
    const name = Buffer.from(it.name, 'utf8');
    const { time, date } = dosTime(it.st.mtimeMs);
    const start = offset;
    // Decided up front, since the local header is already sent by the time
    // the real sizes are known. The margin covers deflate's worst-case growth
    // on data that does not compress.
    const big = !it.dir && it.st.size >= U32 * 0.99;
    const flags = 0x0800 | (it.dir ? 0 : 0x0008);      // UTF-8 names; descriptor
    const method = it.dir ? 0 : 8;

    const extra = big ? Buffer.alloc(20) : Buffer.alloc(0);
    if (big) { extra.writeUInt16LE(0x0001, 0); extra.writeUInt16LE(16, 2); }
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(big ? 45 : 20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(big ? U32 : 0, 18);
    lh.writeUInt32LE(big ? U32 : 0, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(extra.length, 28);
    await put(Buffer.concat([lh, name, extra]));

    let crc = 0, usize = 0, csize = 0;
    if (!it.dir) {
      try {
        await pipeline(
          fs.createReadStream(it.full),
          async function* (src) {
            for await (const c of src) { crc = crc32(c, crc); usize += c.length; yield c; }
          },
          // Level 1: most of what goes through here (installers, archives,
          // media) is already compressed, and on a LAN the deflate would
          // otherwise be slower than the wire.
          zlib.createDeflateRaw({ level: 1 }),
          async function (src) {
            for await (const c of src) { csize += c.length; await put(c); }
          },
          { signal },
        );
      } catch (err) {
        // Headers are gone, so there is no status left to send. Cutting the
        // connection makes the browser report a failed download instead of
        // saving a truncated zip that looks complete.
        res.destroy(err);
        return;
      }
      const dd = Buffer.alloc(big ? 24 : 16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      if (big) { dd.writeBigUInt64LE(BigInt(csize), 8); dd.writeBigUInt64LE(BigInt(usize), 16); }
      else { dd.writeUInt32LE(csize, 8); dd.writeUInt32LE(usize, 12); }
      await put(dd);
    }
    central.push({ name, time, date, flags, method, crc, usize, csize, start, big, dir: it.dir });
  }

  const cdStart = offset;
  for (const e of central) {
    const z = [];
    if (e.usize >= U32) z.push(e.usize);
    if (e.csize >= U32) z.push(e.csize);
    if (e.start >= U32) z.push(e.start);
    const extra = z.length ? Buffer.alloc(4 + z.length * 8) : Buffer.alloc(0);
    if (z.length) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(z.length * 8, 2);
      z.forEach((v, i) => extra.writeBigUInt64LE(BigInt(v), 4 + i * 8));
    }
    const need = e.big || z.length ? 45 : 20;
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE((3 << 8) | 45, 4);                  // made by: unix
    ch.writeUInt16LE(need, 6);
    ch.writeUInt16LE(e.flags, 8);
    ch.writeUInt16LE(e.method, 10);
    ch.writeUInt16LE(e.time, 12);
    ch.writeUInt16LE(e.date, 14);
    ch.writeUInt32LE(e.crc, 16);
    ch.writeUInt32LE(Math.min(e.csize, U32), 20);
    ch.writeUInt32LE(Math.min(e.usize, U32), 24);
    ch.writeUInt16LE(e.name.length, 28);
    ch.writeUInt16LE(extra.length, 30);
    ch.writeUInt32LE(e.dir ? ((0o40755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0, 38);
    ch.writeUInt32LE(Math.min(e.start, U32), 42);
    await put(Buffer.concat([ch, e.name, extra]));
  }
  const cdSize = offset - cdStart;

  const n = central.length;
  if (n >= 0xFFFF || cdStart >= U32 || cdSize >= U32) {
    const z64At = offset;
    const rec = Buffer.alloc(56);
    rec.writeUInt32LE(0x06064b50, 0);
    rec.writeBigUInt64LE(44n, 4);
    rec.writeUInt16LE((3 << 8) | 45, 12);
    rec.writeUInt16LE(45, 14);
    rec.writeBigUInt64LE(BigInt(n), 24);
    rec.writeBigUInt64LE(BigInt(n), 32);
    rec.writeBigUInt64LE(BigInt(cdSize), 40);
    rec.writeBigUInt64LE(BigInt(cdStart), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(z64At), 8);
    loc.writeUInt32LE(1, 16);
    await put(Buffer.concat([rec, loc]));
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(n, 0xFFFF), 8);
  end.writeUInt16LE(Math.min(n, 0xFFFF), 10);
  end.writeUInt32LE(Math.min(cdSize, U32), 12);
  end.writeUInt32LE(Math.min(cdStart, U32), 16);
  await put(end);
  res.end();
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const full = path.resolve(PUBLIC, '.' + rel);
  if (!full.startsWith(PUBLIC)) return json(res, 400, { error: 'bad path' });
  try {
    const data = await fsp.readFile(full);
    res.writeHead(200, { 'content-type': TYPES[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    json(res, 404, { error: 'not found' });
  }
}

// --- server ----------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  // No response may be read as a type other than the one it declares.
  res.setHeader('x-content-type-options', 'nosniff');
  // A target that cannot be parsed or decoded is refused on every route. This
  // runs before the router's try, so an exception here would end the process.
  // It is not logged: it matches no route, so there is no action to record.
  // The one exception is a folder upload, which judges a bad escape itself.
  // new URL folds ".." and backslashes, so some checks judge the path as it was sent.
  const rawPath = req.url.split('?')[0];
  let url;
  try { url = new URL(req.url, 'http://x'); }
  catch {
    if (rawPath.startsWith('/api/view/')) viewHeaders(res);
    return replyAndClose(req, res, 400, { error: 'bad path' });
  }
  if (url.pathname.startsWith('/api/view/')) viewHeaders(res);
  const wantsFolder = (decoded) => (req.method === 'PUT' || req.method === 'HEAD') && url.searchParams.has('folder')
    && (rawPath.startsWith('/api/upload/') || (decoded || '').startsWith('/api/upload/'));
  let p;
  try { p = decodeURIComponent(url.pathname); }
  catch {
    // A bad escape in a folder upload is a refusal like any other odd path.
    if (!wantsFolder(null)) return replyAndClose(req, res, 400, { error: 'bad path' });
    p = url.pathname;
  }
  // Again once decoded, for a route spelled with escapes.
  if (p === '/api/view' || p.startsWith('/api/view/')) viewHeaders(res);

  try {
    if (req.method === 'GET' && p === '/api/config') {
      return json(res, 200, { title: TITLE, subtitle: SUBTITLE, root: path.basename(ROOT),
                              activityLog: ACTIVITY_ON, quickLook: QUICK_LOOK_ON, folderUpload: { ...FOLDER_CAPS } });
    }

    if (req.method === 'GET' && p === '/api/activity') {
      if (!ACTIVITY_ON) return json(res, 404, { error: 'not found' });
      const q = url.searchParams;
      const type = q.get('type') || 'all';
      if (!(type in ACTIVITY_TYPES)) return json(res, 400, { error: 'unknown type' });
      const n = Number(q.get('limit'));
      const limit = Number.isInteger(n) && n > 0 ? Math.min(n, 500) : 100;
      const { items, next } = readActivity(ACTIVITY_TYPES[type], limit, q.get('before'));
      return json(res, 200, { items, next });
    }

    if (req.method === 'GET' && p === '/api/settings') {
      return json(res, 200, settings);
    }

    if (req.method === 'PUT' && p === '/api/settings') {
      const body = await readJson(req);
      const next = { ...settings, icap: cleanIcap({ ...settings.icap, ...body.icap }) };
      const before = settings;
      await saveSettings(next);
      const changes = settingsDiff(before, next);
      if (changes.length) logActivity(req, 'settings', { changes });
      return json(res, 200, settings);
    }

    // Tries the values on the page, not the saved ones, so a server can be
    // checked before it is committed to.
    if (req.method === 'POST' && p === '/api/settings/icap-test') {
      const body = await readJson(req);
      const cfg = cleanIcap({ ...body, enabled: false });
      if (!cfg.host) return json(res, 400, { error: 'Enter the ICAP server first' });
      return json(res, 200, await icapTest(cfg));
    }

    if (req.method === 'GET' && p === '/api/exists') {
      const full = safe(url.searchParams.get('path') || '');
      if (!full || full === ROOT || isPartialName(path.basename(full))) return json(res, 400, { error: 'bad path' });
      return json(res, 200, { exists: fs.existsSync(full) });
    }

    if (req.method === 'GET' && p === '/api/list') {
      const items = await list(url.searchParams.get('dir') || '/');
      return items ? json(res, 200, { items }) : json(res, 400, { error: 'bad path' });
    }

    if (wantsFolder(p)) return await folderUpload(req, res, url, rawPath, p);

    if ((req.method === 'PUT' || req.method === 'HEAD') && p.startsWith('/api/upload/')) {
      const q = parseUploadQuery(url.searchParams);
      if (!q.ok) {
        if (req.method === 'HEAD') { res.writeHead(400); return res.end(); }
        req.resume();
        return refuse(req, res, 'upload', 400, q.error, { path: asked(p.slice('/api/upload'.length)) });
      }
      if (req.method === 'HEAD') {
        if (!q.id) { res.writeHead(404); return res.end(); }
        return await uploadHead(req, res, p.slice('/api/upload'.length), q);
      }
      return await upload(req, res, p.slice('/api/upload'.length), q);
    }

    if (req.method === 'GET' && p.startsWith('/api/download/')) {
      return await download(req, res, p.slice('/api/download'.length));
    }

    if (req.method === 'GET' && p.startsWith('/api/view/')) {
      if (!QUICK_LOOK_ON) return json(res, 404, { error: 'not found' });
      return await view(req, res, p.slice('/api/view'.length));
    }

    // A form POST rather than fetch, so the browser runs the download itself:
    // its own progress, its own save dialog, and no archive held in page memory.
    if (req.method === 'POST' && p === '/api/zip') {
      const form = new URLSearchParams((await readBody(req, 4 * 1024 * 1024)).toString('utf8'));
      const paths = form.getAll('path');
      if (!paths.length) return json(res, 400, { error: 'nothing selected' });
      const dir = form.get('dir') || '/';
      // One folder is named after itself; a selection after the folder it came from.
      const base = paths.length === 1 ? path.posix.basename(paths[0])
        : (dir === '/' ? path.basename(ROOT) : path.posix.basename(dir));
      return await zip(req, res, paths, (base || 'download') + '.zip');
    }

    if (req.method === 'POST' && p === '/api/delete') {
      const { target } = await readJson(req);
      const full = safe(target);
      if (!full || full === ROOT || isPartialName(path.basename(full))) return refuse(req, res, 'delete', 400, 'bad path', { path: asked(target) });
      const existed = fs.existsSync(full);
      await fsp.rm(full, { recursive: true, force: true });
      if (existed) logActivity(req, 'delete', { path: relPath(full) });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/rename') {
      const { target, name } = await readJson(req);
      const full = safe(target);
      const clean = safeName(name);
      if (!full || full === ROOT || isPartialName(path.basename(full))) return refuse(req, res, 'rename', 400, 'bad path', { path: asked(target) });
      if (clean && isPartialName(clean)) return refuse(req, res, 'rename', 400, 'bad name', { path: relPath(full), to: asked(name) });
      if (!clean) return refuse(req, res, 'rename', 400, 'a name cannot contain / or \\', { path: relPath(full), to: asked(name) }, 'bad name');
      const dest = path.join(path.dirname(full), clean);
      if (fs.existsSync(dest)) return refuse(req, res, 'rename', 409, 'that name is taken', { path: relPath(full), to: relPath(dest) }, 'name taken');
      await fsp.rename(full, dest);
      logActivity(req, 'rename', { path: relPath(full), to: relPath(dest) });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/mkdir') {
      const { dir, name } = await readJson(req);
      const base = safe(dir || '/');
      const clean = safeName(name);
      if (!base) return refuse(req, res, 'mkdir', 400, 'bad path', { path: asked(dir) });
      if (clean && isPartialName(clean)) return refuse(req, res, 'mkdir', 400, 'bad name', { path: relPath(base), to: asked(name) });
      if (!clean) return refuse(req, res, 'mkdir', 400, 'a folder name cannot contain / or \\', { path: relPath(base), to: asked(name) }, 'bad name');
      try { await fsp.mkdir(path.join(base, clean), { recursive: false }); }
      catch (err) {
        if (err.code === 'EEXIST') return refuse(req, res, 'mkdir', 409, 'that name is taken', { path: relPath(path.join(base, clean)) }, 'name taken');
        throw err;
      }
      logActivity(req, 'mkdir', { path: relPath(path.join(base, clean)) });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/folder-check') return await folderCheck(req, res);
    if (req.method === 'POST' && p === '/api/folder-done') return await folderDone(req, res);

    if (req.method === 'GET') return await serveStatic(res, p);
    json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    const code = err.status || (err instanceof SyntaxError ? 400 : 500);
    // Validation and bad-JSON refusals on the state-changing routes.
    const attempted = { '/api/settings': req.method === 'PUT' && 'settings', '/api/delete': 'delete',
      '/api/rename': 'rename', '/api/mkdir': 'mkdir', '/api/folder-done': 'upload_folder' }[p];
    if (code === 413 && !res.headersSent) {
      logActivity(req, attempted || (p === '/api/zip' ? 'zip' : 'request'), { result: 'rejected', reason: 'body too large' });
      return replyAndClose(req, res, 413, { error: 'body too large' });
    }
    if (code < 500 && attempted && !res.headersSent) {
      return refuse(req, res, attempted, code, String(err.message || err));
    }
    if (res.headersSent) return res.destroy();
    json(res, code, { error: String(err.message || err) });
  }
});

fs.mkdirSync(ROOT, { recursive: true });

// Unfinished uploads from a previous run: valid, unexpired ones are kept (the
// client may resume them); everything else that looks like a partial is
// debris. This finishes before the server listens. Console lines name the
// file only: the upload id is a secret and never printed.
try {
  const { registry, removed } = await scanPartials(ROOT, Date.now(), PARTIAL_TTL_MS);
  for (const [id, e] of registry) partials.set(id, { ...e, ready: Promise.resolve() });
  for (const f of removed) console.log(`removed stale partial upload: ${f}`);
} catch {
  console.log('could not scan for unfinished uploads; starting with none');
}

// Expired partials are removed every 15 minutes. PARTIAL_SWEEP_MS is a
// tests-only setting, so the tests need not wait that long. unref(): the timer never keeps the
// process alive, so SIGTERM/SIGINT draining is unaffected.
const SWEEP_MS = Number(process.env.PARTIAL_SWEEP_MS) || 15 * 60e3;
setInterval(() => {
  const busy = (id) => active.has(id) || finishing.has(id);
  // Removal happens under the upload's lock, after looking again: a resume
  // that arrived since the candidate was picked wins, and the registry entry
  // goes first (dropEntry) so nobody finds a half-removed upload.
  const remove = (e) => withLock(e.id, async () => {
    const now = Date.now();
    if (partials.get(e.id) !== e || busy(e.id) || now - Math.min(e.meta.lastActivity, now) <= PARTIAL_TTL_MS) return false;
    try { await dropEntry(e); } catch (err) { partials.set(e.id, e); throw err; }
    return true;
  });
  sweepPartials(partials, Date.now(), PARTIAL_TTL_MS, busy, remove)
    .then((gone) => { for (const f of gone) console.log(`removed expired partial upload: ${f}`); })
    .catch(() => {});
}, SWEEP_MS).unref();

// Node's default cuts every request, uploads included, five minutes after it
// starts, however well it is going. Uploads are bounded by going idle instead
// (watchIdle); slow or missing headers are still cut by headersTimeout.
server.requestTimeout = 0;
// KEEP_ALIVE_MS is a tests-only setting, to see an idle socket closed quickly.
if (Number(process.env.KEEP_ALIVE_MS) > 0) server.keepAliveTimeout = Number(process.env.KEEP_ALIVE_MS);
server.listen(PORT, HOST, () => {
  console.log(`${TITLE} — serving ${ROOT} on http://${HOST}:${PORT}`);
});

// Finish what is in flight before exiting. Without this, a restart during a
// large upload drops the connection — the partial is kept and the upload can
// carry on, but finishing is better — and an updater that restarts services
// is exactly the thing most likely to do it.
let closing = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (closing) return process.exit(1);   // second signal: go now
    closing = true;
    console.log(`${sig} — finishing in-flight requests`);
    server.close(() => { console.log('drained, exiting'); process.exit(0); });
  });
}
