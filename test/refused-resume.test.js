// A refused resume is answered at once, not after the whole body; an oversized
// JSON or zip body is a 413. The client streams a large body and must still
// read the JSON answer, never a connection reset.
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
const procs = [], dirs = [];
const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newId = () => crypto.randomBytes(16).toString('hex');

const freePort = () => new Promise((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

async function start(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-'));
  dirs.push(dir);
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
  return { dir, root: path.join(dir, 'files'), port, logFile: path.join(dir, 'state', 'activity.log'),
    output: () => out + err, stderr: () => err };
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

const query = (id, size, lm, extra = '') => `?id=${id}&size=${size}&lastModified=${lm}${extra}`;
const partFile = (s, name, id) => path.join(s.root, `${name}.${id}.part`);

async function put(s, name, id, buf, lm, off) {
  const r = await fetch(`http://127.0.0.1:${s.port}/api/upload/${name}${query(id, buf.length, lm)}${off ? `&offset=${off}` : ''}`,
    { method: 'PUT', body: buf.subarray(off), headers: { 'user-agent': UA } });
  return r.status;
}
async function held(s, name, id, size, lm) {
  const r = await fetch(`http://127.0.0.1:${s.port}/api/upload/${name}${query(id, size, lm)}`, { method: 'HEAD', headers: { 'user-agent': UA } });
  return Number(r.headers.get('x-upload-offset'));
}
// Leaves a partial of `n` bytes by dropping the connection.
async function partial(s, name, id, buf, lm, n) {
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', agent: false,
      path: `/api/upload/${name}${query(id, buf.length, lm)}`, headers: { 'user-agent': UA, 'content-length': buf.length } });
    req.on('error', () => {}); req.on('response', () => {});
    req.write(buf.subarray(0, n), () => { req.destroy(); resolve(); });
  });
  let last = -2;
  for (let i = 0; i < 100; i++) {
    const v = await held(s, name, id, buf.length, lm);
    if (v === last && v > 0) return v;
    last = v; await sleep(60);
  }
  throw new Error('partial never settled');
}
// Server-side count of body bytes read after a refusal (tests only knob).
const drained = (s) => [...s.stderr().matchAll(/refused-read (\d+)/g)].map((m) => Number(m[1]));

after(() => {
  for (const p of procs) p.kill();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const BIG = 20 * MB;

test('a refused resume is answered at once, the client reads the 409 or 404, and little of the body is read', async () => {
  const s = await start({ PIGEONDROP_TEST_REFUSED_STATS: '1' });
  const buf = crypto.randomBytes(2 * MB), id = newId(), lm = 9;
  const h = await partial(s, 'x.bin', id, buf, lm, 800000);
  const before = fs.readFileSync(partFile(s, 'x.bin', id));
  assert.equal(before.length, h);
  const cases = [
    ['wrong offset', 'x.bin', id, buf.length, lm, h + 100, 409, 'resume mismatch'],
    ['wrong size', 'x.bin', id, buf.length + 1, lm, h, 409, 'resume mismatch'],
    ['wrong lastModified', 'x.bin', id, buf.length, lm + 1, h, 409, 'resume mismatch'],
    ['unknown id', 'x.bin', newId(), buf.length, lm, h, 404, 'unknown upload'],
    ['other path', 'y.bin', id, buf.length, lm, h, 404, 'unknown upload'],
  ];
  for (const [label, name, i, size, l, off, code, msg] of cases) {
    const t0 = Date.now();
    // Content-Length is what a real resume at that offset would send; the body is 20 MB regardless.
    const r = await stream(s, 'PUT', `/api/upload/${name}${query(i, size, l, `&offset=${off}`)}`, BIG);
    assert.equal(r.error, null, label + ': client error ' + r.error);
    assert.equal(r.status, code, label);
    assert.equal(r.json.error, msg, label);
    if (code === 409) assert.equal(r.json.held, h, label);
    assert.ok(Date.now() - t0 < 3000, label + ' took ' + (Date.now() - t0));
    assert.ok(fs.readFileSync(partFile(s, 'x.bin', id)).equals(before), label + ': partial changed');
  }
  for (let i = 0; i < 60 && drained(s).length < cases.length; i++) await sleep(100);   // the idle cut runs a moment later
  const reads = drained(s);
  assert.equal(reads.length, cases.length, 'one count per refusal: ' + reads);
  for (const n of reads) assert.ok(n < 2 * MB, 'server read ' + n);
  if (process.env.DBG) console.log('server read per refusal', reads);
  const log = fs.readFileSync(s.logFile, 'utf8');
  assert.ok(!log.includes(id) && !s.output().includes(id));
  assert.ok(!fs.existsSync(path.join(s.root, 'y.bin.' + id + '.part')));
});

test('a matching resume still streams the whole body, and the result request is unaffected', async () => {
  const s = await start({ PIGEONDROP_TEST_REFUSED_STATS: '1' });
  const buf = crypto.randomBytes(3 * MB), id = newId(), lm = 5;
  const h = await partial(s, 'z.bin', id, buf, lm, 900000);
  assert.equal(await put(s, 'z.bin', id, buf, lm, h), 200);
  assert.ok(fs.readFileSync(path.join(s.root, 'z.bin')).equals(buf));
  assert.equal(await put(s, 'z.bin', id, buf, lm, buf.length), 200);   // the result, no body
  assert.equal(drained(s).length, 0);
});

test('a JSON or zip body over the limit is a 413, not a 500, and the client reads it', async () => {
  const s = await start({ PIGEONDROP_TEST_REFUSED_STATS: '1' });
  for (const [p, type] of [['/api/delete', 'application/json'], ['/api/zip', 'application/x-www-form-urlencoded']]) {
    const r = await stream(s, 'POST', p, p === '/api/zip' ? 20 * MB : 5 * MB, { 'content-type': type });
    assert.equal(r.error, null, p + ': client error ' + r.error);
    assert.equal(r.status, 413, p + ' ' + r.text);
    assert.equal(r.json.error, 'body too large');
  }
  for (let i = 0; i < 60 && drained(s).length < 2; i++) await sleep(100);
  assert.equal(drained(s).length, 2);
  // Read, not skipped: a body that was never consumed would count 0 and pass the upper bound alone.
  for (const n of drained(s)) assert.ok(n > 0 && n < 2 * MB, 'server read ' + n);
  // the server is still fine
  const ok = await fetch(`http://127.0.0.1:${s.port}/api/delete`, { method: 'POST', headers: { 'user-agent': UA, 'content-type': 'application/json' }, body: '{"target":"nope"}' });
  assert.notEqual(ok.status, 500);
});

// One keep-alive agent, one socket: a refused request with a small body must
// leave the connection usable for the next request.
test('a refused request with a small body leaves the keep-alive connection usable', async () => {
  const s = await start({ PIGEONDROP_TEST_REFUSED_STATS: '1' });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const call = (method, p, body) => new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: s.port, method, path: p, agent,
      headers: { 'user-agent': UA, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let t = ''; res.on('data', (d) => { t += d; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    r.on('error', (e) => resolve({ error: e.code }));
    r.end(body);
  });
  try {
    for (let i = 0; i < 10; i++) {
      const a = await call('PUT', `/api/upload/a.bin${query(newId(), 10, 1, '&offset=5')}`, '12345');
      assert.equal(a.status, 404, JSON.stringify(a));
      const b = await call('POST', '/api/delete', '{"target":"nope"}');
      assert.ok(!b.error && b.status !== 500, 'follow-up: ' + JSON.stringify(b));
      // an oversized JSON body that still fits the cap
      const c = await call('POST', '/api/delete', JSON.stringify({ x: 'a'.repeat(200 * 1024) }));
      assert.equal(c.status, 413, JSON.stringify(c));
      const d = await call('POST', '/api/delete', '{"target":"nope"}');
      assert.ok(!d.error && d.status !== 500, 'follow-up after 413: ' + JSON.stringify(d));
    }
  } finally { agent.destroy(); }
});
