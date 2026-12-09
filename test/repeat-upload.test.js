// Upload state on HEAD (X-Upload-State), and a repeat of a finished upload
// gets its stored result instead of 409. Server runs as a child process.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

const SERVER = path.join(import.meta.dirname, '..', 'server.js');
const UA = 'pigeon-test/1.0';
const procs = [], dirs = [], servers = [];
const MB = 1024 * 1024;

const freePort = () => new Promise((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

async function start(env = {}, existing = null) {
  const dir = existing || fs.mkdtempSync(path.join(os.tmpdir(), 'pd-'));
  if (!existing) dirs.push(dir);
  const port = await freePort();
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, REPO_ROOT: path.join(dir, 'files'), SETTINGS_FILE: path.join(dir, 'state', 'settings.json'),
           PORT: String(port), HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.push(proc);
  let err = '', out = '';
  proc.stderr.on('data', (d) => { err += d; });
  await new Promise((res, rej) => {
    proc.stdout.on('data', (d) => { out += d; if (String(d).includes('serving')) res(); });
    proc.on('exit', () => rej(new Error('server exited: ' + err)));
  });
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  const base = `http://127.0.0.1:${port}`;
  const logFile = path.join(dir, 'state', 'activity.log');
  const call = (p, o = {}) => fetch(base + p, { ...o, headers: { 'user-agent': UA, ...o.headers } });
  const lines = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const put = (p, body, q = '') => call('/api/upload' + p + q, { method: 'PUT', body });
  const output = () => out + err;      // everything the server printed so far
  return { dir, root: path.join(dir, 'files'), port, logFile, call, lines, put, proc, output, stderr: () => err };
}

// A fake ICAP server that reads the whole chunked body, records what it was
// sent, waits `delay` ms, then answers 204 (clean) or the raw `reply`.
function recordingIcap(delay = 0, reply = 'ICAP/1.0 204 No Content\r\n\r\n') {
  const seen = { reqmods: 0, sizes: [], hashes: [], declared: [] };
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    let counted = false;
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      const he = buf.indexOf('\r\n\r\n');
      if (he === -1) return;
      const head = buf.subarray(0, he).toString('latin1');
      if (!counted) { counted = true; seen.reqmods++; }
      const off = Number(/req-body=(\d+)/.exec(head)[1]);
      let p = he + 4 + off;                         // start of the chunked body
      const parts = [];
      for (;;) {
        const le = buf.indexOf('\r\n', p);
        if (le === -1) return;                      // need more
        const n = parseInt(buf.subarray(p, le).toString('latin1'), 16);
        if (n === 0) break;
        if (buf.length < le + 2 + n + 2) return;
        parts.push(buf.subarray(le + 2, le + 2 + n));
        p = le + 2 + n + 2;
      }
      const body = Buffer.concat(parts);
      seen.sizes.push(body.length);
      seen.hashes.push(crypto.createHash('sha256').update(body).digest('hex'));
      seen.declared.push(Number(/Content-Length: (\d+)/.exec(buf.subarray(0, he + 4 + off).toString('latin1'))[1]));
      buf = Buffer.alloc(0);
      counted = false;
      setTimeout(() => sock.write(reply), delay);
    });
  });
  servers.push(server);
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({ server, port: server.address().port, seen })));
}

async function scanner(s, port, extra = {}) {
  const r = await s.call('/api/settings', { method: 'PUT',
    body: JSON.stringify({ icap: { enabled: true, host: '127.0.0.1', port, ...extra } }) });
  assert.equal(r.status, 200);
}

// A raw socket, so the client keeps writing whatever the server answers (as a
// browser does) and a reset is never hidden by a client library. Streams
// `total` bytes (zeros) in 64 KB writes with backpressure, parses the answer
// and reports any socket error and the bytes written.
function stream(s, method, p, total, headers = {}) {
  return new Promise((resolve) => {
    // error: before the answer was read (a lost answer). late: after it was read in full.
    const out = { status: null, json: null, error: null, late: null, written: 0 };
    const sock = net.connect(s.port, '127.0.0.1');
    const h = { host: 'x', 'user-agent': UA, 'content-length': total, ...headers };
    let got = Buffer.alloc(0), finished = false;
    const finish = () => { if (finished) return; finished = true; clearTimeout(cap); sock.destroy(); setTimeout(() => resolve(out), 20); };
    const cap = setTimeout(finish, 20000); cap.unref();
    sock.on('data', (c) => {
      got = Buffer.concat([got, c]);
      const he = got.indexOf('\r\n\r\n');
      if (he === -1 || out.status) return;
      const head = got.subarray(0, he).toString('latin1');
      const cl = Number(/content-length: (\d+)/i.exec(head)?.[1] || 0);
      if (got.length < he + 4 + cl) return;
      out.status = Number(/^HTTP\/1\.1 (\d+)/.exec(head)[1]);
      out.text = got.subarray(he + 4, he + 4 + cl).toString('utf8');
      try { out.json = JSON.parse(out.text); } catch {}
      // Keep writing for a moment after the answer, as a page still uploading would.
      setTimeout(finish, 300);
    });
    sock.on('error', (e) => { if (out.status) out.late = e.code; else out.error = e.code || String(e); finish(); });
    sock.on('close', () => { if (!out.status && !out.error) out.error = 'closed without an answer'; finish(); });
    sock.write(`${method} ${p} HTTP/1.1\r\n` + Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
    const chunk = Buffer.alloc(64 * 1024);
    const pump = () => {
      while (out.written < total && !finished) {
        const n = Math.min(chunk.length, total - out.written);
        out.written += n;
        if (!sock.write(chunk.subarray(0, n))) return sock.once('drain', pump);
      }
    };
    pump();
  });
}


const BLOCK = 'ICAP/1.0 200 OK\r\nX-Response-Info: Blocked\r\nX-Response-Desc: Malware found\r\n' +
  'X-Infection-Found: Type=0; Resolution=2; Threat=EICAR-Test;\r\nEncapsulated: res-hdr=0, res-body=10\r\n\r\n';
after(() => {
  for (const p of procs) p.kill();
  for (const sv of servers) sv.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newId = () => crypto.randomBytes(16).toString('hex');
const query = (id, size, lm, extra = '') => `?id=${id}&size=${size}&lastModified=${lm}${extra}`;
const head = (s, name, id, size, lm) => fetch(`http://127.0.0.1:${s.port}/api/upload/${name}${query(id, size, lm)}`, { method: 'HEAD', headers: { 'user-agent': UA } });
const drained = (s) => [...s.stderr().matchAll(/refused-read (\d+)/g)].map((m) => Number(m[1]));

// Sends a whole upload on a raw socket and never reads the answer. The socket
// stays open until the caller drops it (after the server has saved the upload):
// a client that closes (FIN or reset) before the server has read the last bytes
// makes Node's HTTP server drop the body it has not consumed yet, so the server
// then rightly keeps a partial and waits for a resume. That is a different
// scenario; here the answer is lost after the server has the whole body.
function sendAndHangUp(s, name, id, buf, lm) {
  const sock = net.connect(s.port, '127.0.0.1');
  sock.on('error', () => {});
  sock.on('data', () => {});          // the answer is never read
  setTimeout(() => sock.destroy(), 30000).unref();
  sock.write(`PUT /api/upload/${name}${query(id, buf.length, lm)} HTTP/1.1\r\nhost: x\r\nuser-agent: ${UA}\r\ncontent-length: ${buf.length}\r\n\r\n`);
  sock.write(buf);
  return sock;
}
async function until(fn, label) {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error('never: ' + label);
}
// An upload whose answer is lost: finished and saved, the file in place.
async function lost(env, delay = 200, reply) {
  const s = await start(env);
  const ic = await recordingIcap(delay, reply);
  await scanner(s, ic.port);
  const buf = crypto.randomBytes(300 * 1024), id = newId(), lm = 77;
  const sock = sendAndHangUp(s, 'a.bin', id, buf, lm);
  // The server's own word that the result is stored (any status), not a guess from timing.
  try { await until(async () => (await head(s, 'a.bin', id, buf.length, lm)).headers.get('x-upload-state') === 'saved', 'finished'); }
  catch (e) { const h = await head(s, 'a.bin', id, buf.length, lm); throw new Error(e.message + ' DIAG ' + h.status + ' ' + h.headers.get('x-upload-state') + ' ' + h.headers.get('x-upload-offset') + ' reqmods=' + ic.seen.reqmods + ' files=' + fs.readdirSync(s.root) + ' out=' + s.output()); }
  sock.destroy();     // the connection is gone and the answer with it
  return { s, ic, buf, id, lm };
}
const repeat = (s, name, id, size, lm, extra = '', total = size) =>
  stream(s, 'PUT', `/api/upload/${name}${query(id, size, lm, extra)}`, total);

test('a repeat of a finished upload, from offset 0 or with no offset, gets the stored 200 and nothing else happens', async () => {
  const { s, ic, buf, id, lm } = await lost({});
  const file = path.join(s.root, 'a.bin');
  assert.ok(fs.readFileSync(file).equals(buf));
  const logBefore = s.lines().length;
  for (const extra of ['&offset=0', '']) {
    const r = await repeat(s, 'a.bin', id, buf.length, lm, extra);
    assert.equal(r.error, null);
    assert.equal(r.status, 200, extra);
    assert.deepEqual({ ok: r.json.ok, name: r.json.name, size: r.json.size }, { ok: true, name: 'a.bin', size: buf.length });
  }
  assert.deepEqual(fs.readdirSync(s.root), ['a.bin']);      // no "a (2).bin", no partial
  assert.ok(fs.readFileSync(file).equals(buf));
  assert.equal(ic.seen.reqmods, 1);
  const added = s.lines().slice(logBefore);
  assert.equal(added.length, 2);
  for (const l of added) assert.deepEqual([l.action, l.result, l.reason], ['upload', 'rejected', 'repeat of a finished upload']);
  assert.ok(!fs.readFileSync(s.logFile, 'utf8').includes(id) && !s.output().includes(id));
});

test('a 30 MB repeat of a finished upload is answered at once and the server reads about the 1 MB cap', async () => {
  const { s, ic, buf, id, lm } = await lost({ PIGEONDROP_TEST_REFUSED_STATS: '1' });
  const big = 30 * MB;
  // Same id/path/lastModified but the size must match too, so repeat a 30 MB upload.
  const s2 = await start({ PIGEONDROP_TEST_REFUSED_STATS: '1' });
  const ic2 = await recordingIcap(100);
  await scanner(s2, ic2.port);
  const id2 = newId();
  const first = await stream(s2, 'PUT', `/api/upload/b.bin${query(id2, big, 3)}`, big);
  assert.equal(first.status, 200, first.text);
  assert.equal(ic2.seen.reqmods, 1);
  const t0 = Date.now();
  const r = await stream(s2, 'PUT', `/api/upload/b.bin${query(id2, big, 3)}`, big);
  assert.equal(r.error, null);
  assert.equal(r.status, 200);
  assert.equal(r.json.name, 'b.bin');
  assert.ok(Date.now() - t0 < 3000);
  await until(() => drained(s2).length >= 1, 'refused-read');
  const n = drained(s2)[0];
  if (process.env.DBG) console.log('30 MB repeat: server read', n);
  assert.ok(n > 0 && n < 2 * MB, 'server read ' + n);
  assert.equal(ic2.seen.reqmods, 1);
  assert.deepEqual(fs.readdirSync(s2.root), ['b.bin']);
  assert.ok(!s2.output().includes(id2));
});

test('anything that does not match the finished upload behaves as before', async () => {
  const { s, buf, id, lm } = await lost({ PIGEONDROP_TEST_REFUSED_STATS: '1' });
  const n = buf.length;
  const seen = {};
  const cases = {
    'different size': () => repeat(s, 'a.bin', id, n + 1, lm),
    'different lastModified': () => repeat(s, 'a.bin', id, n, lm + 1),
    'different id': () => repeat(s, 'a.bin', newId(), n, lm),
    'no id': () => stream(s, 'PUT', `/api/upload/a.bin?size=${n}&lastModified=${lm}`, n),
    'offset in the middle': () => repeat(s, 'a.bin', id, n, lm, '&offset=1000'),
    'different path': () => repeat(s, 'c.bin', id, n, lm),
  };
  for (const [label, fn] of Object.entries(cases)) {
    const r = await fn();
    assert.equal(r.error, null, label);
    seen[label] = [r.status, r.json];
  }
  if (process.env.DBG) console.log(JSON.stringify(seen));
  assert.deepEqual(seen['different size'], [409, { error: 'exists', name: 'a.bin' }]);
  assert.deepEqual(seen['different lastModified'], [409, { error: 'exists', name: 'a.bin' }]);
  assert.deepEqual(seen['different id'], [409, { error: 'exists', name: 'a.bin' }]);
  assert.deepEqual(seen['no id'], [400, { error: 'id required' }]);
  assert.deepEqual(seen['offset in the middle'], [404, { error: 'unknown upload' }]);
  assert.equal(seen['different path'][0], 200);
  assert.equal(seen['different path'][1].name, 'c.bin');
  assert.ok(fs.readFileSync(path.join(s.root, 'a.bin')).equals(buf));
});

test('a repeat after the result window is a 409 exists, as before', async () => {
  const { s, buf, id, lm } = await lost({ PIGEONDROP_TEST_RESULT_KEEP_MS: '1500' });
  await sleep(2000);
  const r = await repeat(s, 'a.bin', id, buf.length, lm);
  assert.equal(r.status, 409);
  assert.deepEqual(r.json, { error: 'exists', name: 'a.bin' });
  const h = await head(s, 'a.bin', id, buf.length, lm);
  assert.equal(h.status, 404);
  assert.equal(h.headers.get('x-upload-state'), null);
});

test('a stored 422 is returned as 422 on a repeat, and the blocked file stays absent', async () => {
  const { s, ic, buf, id, lm } = await lost({}, 100, BLOCK);
  const h = await head(s, 'a.bin', id, buf.length, lm);
  assert.equal(h.headers.get('x-upload-state'), 'saved');
  const r = await repeat(s, 'a.bin', id, buf.length, lm);
  assert.equal(r.status, 422);
  assert.equal(r.json.error, 'blocked');
  assert.equal(r.json.name, 'a.bin');
  assert.ok(!fs.existsSync(path.join(s.root, 'a.bin')));
  assert.deepEqual(fs.readdirSync(s.root), []);
  assert.equal(ic.seen.reqmods, 1);
  assert.ok(!fs.readFileSync(s.logFile, 'utf8').includes(id) && !s.output().includes(id));
});
