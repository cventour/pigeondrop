// Resumable upload tests (server side). The server runs as a child process
// against a temp folder, as in activity.test.js; HEAD, explicit Content-Length,
// chunked bodies and dropped sockets go through node:http directly.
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
  return { dir, root: path.join(dir, 'files'), port, logFile, call, lines, put, proc, output };
}

// A fake ICAP server that replies at once. `reply` is the raw response head.
function fakeIcap(reply) {
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = '';
    sock.on('data', (c) => { buf += c.toString('latin1'); if (buf.includes('REQMOD')) sock.write(reply); });
  });
  servers.push(server);
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({ server, port: server.address().port })));
}
const BLOCK = 'ICAP/1.0 200 OK\r\nX-Response-Info: Blocked\r\nX-Response-Desc: Malware found\r\n' +
  'X-Infection-Found: Type=0; Resolution=2; Threat=EICAR-Test;\r\nEncapsulated: res-hdr=0, res-body=10\r\n\r\n';
const FAULT = 'ICAP/1.0 500 Server Error\r\n\r\n';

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

after(() => {
  for (const p of procs) p.kill();
  for (const sv of servers) sv.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newId = () => crypto.randomBytes(16).toString('hex');
const MB = 1024 * 1024;

// A raw request. `send` gets the request and may write however it likes; with
// a plain `body` the request is sent whole with an explicit Content-Length.
function raw(s, method, p, { headers = {}, body = null, send = null } = {}) {
  return new Promise((resolve, reject) => {
    const h = { 'user-agent': UA, ...headers };
    if (body && !send && !h['transfer-encoding'] && h['content-length'] === undefined) h['content-length'] = body.length;
    // Keep-alive, as a browser would: a refused request's body is then drained
    // rather than cut off by a reset before the client has read the answer.
    const agent = new http.Agent({ keepAlive: true });
    const req = http.request({ host: '127.0.0.1', port: s.port, method, path: p, headers: h, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        agent.destroy();
        const text = Buffer.concat(chunks).toString('utf8');
        let j = null; try { j = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json: j });
      });
    });
    req.on('error', reject);
    if (send) send(req); else req.end(body);
  });
}

const query = (id, size, lm, extra = '') => `?id=${id}&size=${size}&lastModified=${lm}${extra}`;
const head = (s, name, id, size, lm) => raw(s, 'HEAD', `/api/upload/${name}${query(id, size, lm)}`);
const putRaw = (s, name, id, buf, lm, { offset = null, mode = null, headers = {} } = {}) =>
  raw(s, 'PUT', `/api/upload/${name}${query(id, buf.length + (offset || 0), lm)}${offset === null ? '' : `&offset=${offset}`}${mode ? `&mode=${mode}` : ''}`,
    { body: buf, headers });

// Send `buf` as a PUT of the whole file (or from `offset`), then drop the
// socket after `n` bytes. Resolves once the bytes are written to the socket.
function dropAfter(s, name, id, total, lm, offset, n, { mode = null, keepOpen = false } = {}) {
  return new Promise((resolve, reject) => {
    const slice = total.subarray(offset);
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', agent: false,
      path: `/api/upload/${name}${query(id, total.length, lm)}${offset ? `&offset=${offset}` : ''}${mode ? `&mode=${mode}` : ''}`,
      headers: { 'user-agent': UA, 'content-length': slice.length } });
    req.on('error', () => {});
    req.on('response', () => {});
    req.write(slice.subarray(0, n), (err) => {
      if (err) return reject(err);
      if (!keepOpen) req.destroy();
      resolve(req);
    });
  });
}

// What the server says it holds, once it has stopped changing.
async function held(s, name, id, size, lm) {
  let last = -2;
  for (let i = 0; i < 100; i++) {
    const r = await head(s, name, id, size, lm);
    const v = r.status === 200 ? Number(r.headers['x-upload-offset']) : -1;
    if (v === last) return v;
    last = v;
    await sleep(60);
  }
  throw new Error('offset never settled');
}

const leftovers = (s) => {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(path.join(d, e.name)); else if (/\.part(\.json)?(\.tmp)?$/.test(e.name)) out.push(e.name); } };
  walk(s.root);
  return out;
};
const partFile = (s, name, id) => path.join(s.root, `${name}.${id}.part`);

test('two parts: a dropped upload resumes from what the server holds and finishes once', async () => {
  const s = await start();
  const buf = crypto.randomBytes(3 * MB), id = newId(), lm = 1700000000000;
  await dropAfter(s, 'big.bin', id, buf, lm, 0, 1.2 * MB | 0);
  const h = await held(s, 'big.bin', id, buf.length, lm);
  assert.ok(h > 0 && h < buf.length, `held ${h}`);
  const r = await putRaw(s, 'big.bin', id, buf.subarray(h), lm, { offset: h });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.ok, r.json.name, r.json.size, r.json.scan], [true, 'big.bin', buf.length, 'off']);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'big.bin'))), sha(buf));
  assert.deepEqual(leftovers(s), []);
  // finished: HEAD now says everything is held, so a lost answer is not re-sent
  const done = await head(s, 'big.bin', id, buf.length, lm);
  assert.equal(done.status, 200);
  assert.equal(done.headers['x-upload-offset'], String(buf.length));
});

test('three parts, and a resume at offset 0 after a drop that held nothing', async () => {
  const s = await start();
  const buf = crypto.randomBytes(3 * MB), id = newId(), lm = 5;
  await dropAfter(s, 'a.bin', id, buf, lm, 0, 0);       // nothing sent before the drop
  await sleep(150);
  assert.equal(await held(s, 'a.bin', id, buf.length, lm), 0);
  await dropAfter(s, 'a.bin', id, buf, lm, 0, 1 * MB);  // same id, offset absent: resumes at 0
  const h1 = await held(s, 'a.bin', id, buf.length, lm);
  assert.ok(h1 > 0 && h1 < buf.length);
  await dropAfter(s, 'a.bin', id, buf, lm, h1, 1 * MB, {});
  const h2 = await held(s, 'a.bin', id, buf.length, lm);
  assert.ok(h2 > h1 && h2 < buf.length, `${h1} ${h2}`);
  const r = await putRaw(s, 'a.bin', id, buf.subarray(h2), lm, { offset: h2 });
  assert.equal(r.status, 200, r.text);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'a.bin'))), sha(buf));
  assert.deepEqual(leftovers(s), []);
});

test('HEAD answers 200 with the offset for a match and the same empty 404 for anything else', async () => {
  const s = await start();
  const buf = crypto.randomBytes(2 * MB), id = newId(), lm = 77;
  await dropAfter(s, 'h.bin', id, buf, lm, 0, 700000);
  const h = await held(s, 'h.bin', id, buf.length, lm);
  const ok = await head(s, 'h.bin', id, buf.length, lm);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['x-upload-offset'], String(h));
  for (const r of [
    await head(s, 'h.bin', newId(), buf.length, lm),            // unknown id
    await head(s, 'other.bin', id, buf.length, lm),             // other path
    await head(s, 'h.bin', id, buf.length + 1, lm),             // wrong size
    await head(s, 'h.bin', id, buf.length, lm + 1),             // wrong lastModified
    await head(s, 'sub/h.bin', id, buf.length, lm),
  ]) { assert.equal(r.status, 404); assert.equal(r.text, ''); assert.equal(r.headers['x-upload-offset'], undefined); }
  assert.equal((await raw(s, 'HEAD', '/api/upload/h.bin?id=nope&size=1&lastModified=1')).status, 400);
  assert.equal((await raw(s, 'HEAD', '/api/upload/h.bin')).status, 404);
});

test('a resume that does not line up is refused and the partial is never touched', async () => {
  const s = await start();
  const buf = crypto.randomBytes(2 * MB), id = newId(), lm = 9;
  await dropAfter(s, 'x.bin', id, buf, lm, 0, 800000);
  const h = await held(s, 'x.bin', id, buf.length, lm);
  const before = fs.readFileSync(partFile(s, 'x.bin', id));
  assert.equal(before.length, h);
  const same = () => assert.ok(fs.readFileSync(partFile(s, 'x.bin', id)).equals(before), 'partial changed');

  // wrong id
  let r = await putRaw(s, 'x.bin', newId(), buf.subarray(h), lm, { offset: h });
  assert.equal(r.status, 404); assert.deepEqual(r.json, { error: 'unknown upload' }); same();
  // offset without an id
  r = await raw(s, 'PUT', `/api/upload/x.bin?offset=${h}`, { body: buf.subarray(h) });
  assert.equal(r.status, 400); same();
  // the id, but for a different path
  r = await putRaw(s, 'y.bin', id, buf.subarray(h), lm, { offset: h });
  assert.equal(r.status, 404); same();
  assert.ok(!fs.existsSync(path.join(s.root, 'y.bin.' + id + '.part')));
  // offset too low and too high
  for (const off of [h - 100, h + 100]) {
    r = await putRaw(s, 'x.bin', id, buf.subarray(off), lm, { offset: off });
    assert.equal(r.status, 409); assert.deepEqual(r.json, { error: 'resume mismatch', held: h }); same();
  }
  // size and lastModified changed
  r = await raw(s, 'PUT', `/api/upload/x.bin${query(id, buf.length + 1, lm)}&offset=${h}`, { body: buf.subarray(h) });
  assert.equal(r.status, 409); assert.equal(r.json.held, h); same();
  r = await raw(s, 'PUT', `/api/upload/x.bin${query(id, buf.length, lm + 1)}&offset=${h}`, { body: buf.subarray(h) });
  assert.equal(r.status, 409); same();
  // a second id on the same filename gets its own partial and leaves the first alone
  const id2 = newId();
  await dropAfter(s, 'x.bin', id2, buf, lm, 0, 300000);
  await held(s, 'x.bin', id2, buf.length, lm);
  assert.ok(fs.existsSync(partFile(s, 'x.bin', id2)));
  same();
  // and the log never holds either id
  const log = fs.readFileSync(s.logFile, 'utf8');
  assert.ok(!log.includes(id) && !log.includes(id2));
  // the real resume still works
  r = await putRaw(s, 'x.bin', id, buf.subarray(h), lm, { offset: h });
  assert.equal(r.status, 200, r.text);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'x.bin'))), sha(buf));
});

test('bad parameters are 400 over HTTP and create nothing', async () => {
  const s = await start();
  const id = newId();
  const bad = [
    `?id=a&id=b&size=1&lastModified=1`,
    `?id=${id}&id=${id}&size=1&lastModified=1`,
    `?id=%2e%2e%2f%2e%2e%2fetc&size=1&lastModified=1`,
    `?id=%00${id.slice(1)}&size=1&lastModified=1`,
    `?id=${id.toUpperCase()}&size=1&lastModified=1`,
    `?id=${id}&size=1`,
    `?id=${id}&lastModified=1`,
    `?id=${id}&size=-1&lastModified=1`,
    `?id=${id}&size=1&lastModified=1&offset=`,
    `?id=${id}&size=1&lastModified=1&offset=1.5`,
    `?id=${id}&size=99999999999999999&lastModified=1`,
    `?size=1&lastModified=1`,
    `?offset=1`,
  ];
  for (const q of bad) {
    const r = await raw(s, 'PUT', '/api/upload/v.bin' + q, { body: Buffer.from('x') });
    assert.equal(r.status, 400, q);
    assert.equal(typeof r.json.error, 'string');
    assert.ok(!r.text.includes(id), 'error body must not echo the id');
  }
  assert.deepEqual(fs.readdirSync(s.root), []);
  assert.deepEqual(fs.readdirSync(s.dir).sort(), ['files', 'state']);
  // a path that tries to climb out stays inside the root
  const r = await raw(s, 'PUT', `/api/upload/..%2f..%2fescape.bin${query(id, 1, 1)}`, { body: Buffer.from('x') });
  assert.equal(r.status, 200);
  assert.deepEqual(fs.readdirSync(s.dir).sort(), ['files', 'state']);
  assert.ok(fs.existsSync(path.join(s.root, 'escape.bin')));
});

test('Content-Length rules for id uploads', async () => {
  const s = await start();
  const buf = crypto.randomBytes(1 * MB), id = newId(), lm = 3;
  // chunked first PUT: no Content-Length
  let r = await raw(s, 'PUT', `/api/upload/c.bin${query(id, buf.length, lm)}`,
    { headers: { 'transfer-encoding': 'chunked' }, body: buf });
  assert.equal(r.status, 411);
  // a first PUT whose length is not the size
  r = await raw(s, 'PUT', `/api/upload/c.bin${query(id, buf.length + 1, lm)}`, { body: buf });
  assert.equal(r.status, 400);
  assert.deepEqual(leftovers(s), []);
  // start properly, drop, then break the rules on the resume
  await dropAfter(s, 'c.bin', id, buf, lm, 0, 300000);
  const h = await held(s, 'c.bin', id, buf.length, lm);
  r = await raw(s, 'PUT', `/api/upload/c.bin${query(id, buf.length, lm)}&offset=${h}`,
    { headers: { 'transfer-encoding': 'chunked' }, body: buf.subarray(h) });
  assert.equal(r.status, 411);
  r = await raw(s, 'PUT', `/api/upload/c.bin${query(id, buf.length, lm)}&offset=${h}`, { body: buf.subarray(h + 1) });
  assert.equal(r.status, 400);
  r = await raw(s, 'PUT', `/api/upload/c.bin${query(id, buf.length, lm)}&offset=${h}`, { body: Buffer.concat([buf.subarray(h), Buffer.from('x')]) });
  assert.equal(r.status, 400);
  assert.equal(fs.statSync(partFile(s, 'c.bin', id)).size, h, 'no byte was appended by a refused request');
  // the exact length is accepted and the file ends up exactly `size` long
  r = await putRaw(s, 'c.bin', id, buf.subarray(h), lm, { offset: h });
  assert.equal(r.status, 200);
  assert.equal(fs.statSync(path.join(s.root, 'c.bin')).size, buf.length);
});

test('an upload in three PUTs is scanned once, as the whole file', async () => {
  const s = await start();
  const ic = await recordingIcap();
  await scanner(s, ic.port);
  const buf = crypto.randomBytes(3 * MB), id = newId(), lm = 11;
  await dropAfter(s, 'scan.bin', id, buf, lm, 0, 1 * MB);
  const h1 = await held(s, 'scan.bin', id, buf.length, lm);
  await dropAfter(s, 'scan.bin', id, buf, lm, h1, 1 * MB);
  const h2 = await held(s, 'scan.bin', id, buf.length, lm);
  assert.equal(ic.seen.reqmods, 0, 'nothing is scanned while the file is incomplete');
  const r = await putRaw(s, 'scan.bin', id, buf.subarray(h2), lm, { offset: h2 });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.scan, 'clean');
  assert.equal(ic.seen.reqmods, 1);
  assert.deepEqual(ic.seen.sizes, [buf.length]);
  assert.deepEqual(ic.seen.declared, [buf.length]);
  assert.deepEqual(ic.seen.hashes, [sha(buf)]);
  assert.deepEqual(leftovers(s), []);
});

test('blocked, scan error fail-closed and fail-open verdicts for a resumed upload', async () => {
  const s = await start();
  const buf = crypto.randomBytes(1 * MB);
  // The upload really is split: the first PUT is dropped part way, HEAD shows
  // what is held, the second PUT carries only the missing bytes, and the
  // scanner sees the whole file once, while the .part is complete.
  const run = async (name, ic) => {
    const id = newId();
    await dropAfter(s, name, id, buf, 1, 0, 300000);
    const h = await held(s, name, id, buf.length, 1);
    assert.ok(h > 0 && h < buf.length, `held ${h}`);
    assert.equal(fs.statSync(partFile(s, name, id)).size, h, 'the .part holds exactly what HEAD says');
    const before = ic.seen.reqmods;
    const rest = buf.subarray(h);
    assert.equal(rest.length, buf.length - h);
    const pending = raw(s, 'PUT', `/api/upload/${name}${query(id, buf.length, 1)}&offset=${h}`,
      { body: rest, headers: { 'content-length': buf.length - h } });
    for (let i = 0; i < 100 && ic.seen.reqmods === before; i++) await sleep(20);
    assert.equal(ic.seen.reqmods, before + 1, 'the scan starts once the last byte is in');
    assert.equal(fs.statSync(partFile(s, name, id)).size, buf.length, 'the .part grew by exactly the missing bytes');
    const r = await pending;
    assert.deepEqual(ic.seen.sizes.slice(-1), [buf.length], 'the scanner saw the whole file');
    assert.deepEqual(ic.seen.hashes.slice(-1), [sha(buf)]);
    assert.equal(ic.seen.reqmods, before + 1, 'scanned exactly once');
    return r;
  };
  const a = await recordingIcap(300, BLOCK);
  await scanner(s, a.port);
  let r = await run('bad.bin', a);
  assert.equal(r.status, 422);
  assert.equal(r.json.error, 'blocked');
  assert.equal(r.json.threat, 'EICAR-Test');
  assert.deepEqual(leftovers(s), []);
  assert.ok(!fs.existsSync(path.join(s.root, 'bad.bin')));
  assert.equal(s.lines().filter((e) => e.action === 'upload_blocked').length, 1);

  const b = await recordingIcap(300, FAULT);
  await scanner(s, b.port, { failClosed: true });
  r = await run('err.bin', b);
  assert.equal(r.status, 502);
  assert.deepEqual(leftovers(s), []);
  assert.ok(!fs.existsSync(path.join(s.root, 'err.bin')));

  await scanner(s, b.port, { failClosed: false });
  r = await run('open.bin', b);
  assert.equal(r.status, 200);
  assert.equal(r.json.scan, 'skipped');
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'open.bin'))), sha(buf));
  assert.deepEqual(leftovers(s), []);
  const errs = s.lines().filter((e) => e.action === 'upload_scan_error');
  assert.deepEqual(errs.map((e) => e.result), ['rejected', 'accepted']);
});

test('a client that drops during the scan gets the stored result, and nothing is scanned twice', async () => {
  const s = await start();
  const ic = await recordingIcap(700);
  await scanner(s, ic.port);
  const buf = crypto.randomBytes(1 * MB), id = newId(), lm = 21;
  const req = await dropAfter(s, 'slow.bin', id, buf, lm, 0, buf.length, { keepOpen: true });
  await sleep(250);                       // all bytes are in; the scan is running
  req.destroy();
  // the file is complete, so HEAD says so
  assert.equal(await held(s, 'slow.bin', id, buf.length, lm), buf.length);
  // an empty PUT at offset=size while the scan still runs waits for it
  let r = await putRaw(s, 'slow.bin', id, Buffer.alloc(0), lm, { offset: buf.length });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.size, buf.length);
  // and once more afterwards: the same answer, no second scan
  r = await putRaw(s, 'slow.bin', id, Buffer.alloc(0), lm, { offset: buf.length });
  assert.equal(r.status, 200);
  assert.equal(r.json.scan, 'clean');
  assert.equal(ic.seen.reqmods, 1);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'slow.bin'))), sha(buf));
  assert.equal(s.lines().filter((e) => e.action === 'upload').length, 1);
  assert.deepEqual(leftovers(s), []);
});

test('mode keep, replace and none are decided when the upload finishes', async () => {
  const s = await start();
  const buf = crypto.randomBytes(1 * MB);
  const first = async (name, mode) => {
    const id = newId();
    await dropAfter(s, name, id, buf, 1, 0, 300000, { mode });
    return { id, h: await held(s, name, id, buf.length, 1) };
  };
  // keep: the name appears while the upload runs
  let u = await first('k.txt', 'keep');
  fs.writeFileSync(path.join(s.root, 'k.txt'), 'original');
  let r = await putRaw(s, 'k.txt', u.id, buf.subarray(u.h), 1, { offset: u.h, mode: 'replace' });   // a mode on the resume is ignored
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.name, 'k (2).txt');
  assert.equal(fs.readFileSync(path.join(s.root, 'k.txt'), 'utf8'), 'original');
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'k (2).txt'))), sha(buf));
  // replace
  fs.writeFileSync(path.join(s.root, 'r.txt'), 'old');
  u = await first('r.txt', 'replace');
  r = await putRaw(s, 'r.txt', u.id, buf.subarray(u.h), 1, { offset: u.h });
  assert.equal(r.status, 200, r.text);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'r.txt'))), sha(buf));
  const up = s.lines().filter((e) => e.action === 'upload' && e.path === '/r.txt' && e.result === 'off');
  assert.equal(up.length, 1);
  assert.equal(up[0].replaced, true);
  // none, onto a file that already exists: refused up front
  fs.writeFileSync(path.join(s.root, 'n.txt'), 'mine');
  r = await raw(s, 'PUT', `/api/upload/n.txt${query(newId(), buf.length, 1)}`, { body: buf });
  assert.equal(r.status, 409);
  assert.deepEqual(r.json, { error: 'exists', name: 'n.txt' });
  assert.deepEqual(leftovers(s), []);
  // none, and the file appears while the upload runs: refused, not overwritten
  fs.rmSync(path.join(s.root, 'n.txt'));
  u = await first('n.txt', null);
  fs.writeFileSync(path.join(s.root, 'n.txt'), 'mine');
  r = await putRaw(s, 'n.txt', u.id, buf.subarray(u.h), 1, { offset: u.h });
  assert.equal(r.status, 409);
  assert.deepEqual(r.json, { error: 'exists', name: 'n.txt' });
  assert.equal(fs.readFileSync(path.join(s.root, 'n.txt'), 'utf8'), 'mine');
  assert.deepEqual(leftovers(s), []);
});

test('the same id takes over from a request that is still open', async () => {
  const s = await start();
  const buf = crypto.randomBytes(3 * MB), id = newId(), lm = 31;
  const old = await dropAfter(s, 'take.bin', id, buf, lm, 0, 1 * MB, { keepOpen: true });   // half-open: the socket stays up
  let oldClosed = false;
  old.on('close', () => { oldClosed = true; });
  const h = await held(s, 'take.bin', id, buf.length, lm);
  assert.ok(h > 0);
  const r = await putRaw(s, 'take.bin', id, buf.subarray(h), lm, { offset: h });
  assert.equal(r.status, 200, r.text);
  assert.ok(oldClosed, 'the old connection was cut');
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'take.bin'))), sha(buf));
  assert.deepEqual(leftovers(s), []);
});

test('an unknown or forgotten upload is 404, and a registry entry without its file is dropped', async () => {
  const s = await start();
  const buf = crypto.randomBytes(500000), id = newId();
  // nonzero offset with nothing registered
  let r = await putRaw(s, 'u.bin', id, buf.subarray(100), 1, { offset: 100 });
  assert.equal(r.status, 404);
  assert.deepEqual(r.json, { error: 'unknown upload' });
  // register one, delete its .part behind the server's back, then try to resume
  await dropAfter(s, 'u.bin', id, buf, 1, 0, 200000);
  const h = await held(s, 'u.bin', id, buf.length, 1);
  fs.rmSync(partFile(s, 'u.bin', id));
  r = await putRaw(s, 'u.bin', id, buf.subarray(h), 1, { offset: h });
  assert.equal(r.status, 404);
  assert.deepEqual(r.json, { error: 'unknown upload' });
  assert.deepEqual(leftovers(s), [], 'the sidecar went with it');
  assert.equal((await head(s, 'u.bin', id, buf.length, 1)).status, 404);
});

test('too many unfinished uploads is 429, and a free slot reopens', async () => {
  const s = await start({ PARTIAL_UPLOADS_MAX: '2' });
  const buf = crypto.randomBytes(400000);
  const ids = [newId(), newId(), newId()];
  for (const id of ids.slice(0, 2)) { await dropAfter(s, 'm.bin', id, buf, 1, 0, 100000); await held(s, 'm.bin', id, buf.length, 1); }
  const r = await raw(s, 'PUT', `/api/upload/m2.bin${query(ids[2], buf.length, 1)}`, { body: buf });
  assert.equal(r.status, 429);
  assert.deepEqual(r.json, { error: 'too many unfinished uploads on this server; try again later' });
  assert.ok(!fs.existsSync(path.join(s.root, 'm2.bin')));
  // finishing one frees a slot
  const h = await held(s, 'm.bin', ids[0], buf.length, 1);
  assert.equal((await putRaw(s, 'm.bin', ids[0], buf.subarray(h), 1, { offset: h })).status, 200);
  assert.equal((await raw(s, 'PUT', `/api/upload/m2.bin${query(ids[2], buf.length, 1)}`, { body: buf })).status, 200);
});

test('a file name that looks like a partial, or is too long to carry one, is refused', async () => {
  const s = await start();
  for (const name of ['x.part', 'x.part.json', 'x.part.json.tmp']) {
    const r = await s.put('/' + name, 'data');                       // no id
    assert.equal(r.status, 400, name);
    assert.deepEqual(await r.json(), { error: 'bad filename' });
  }
  const r2 = await raw(s, 'PUT', `/api/upload/x.part${query(newId(), 1, 1)}`, { body: Buffer.from('x') });
  assert.equal(r2.status, 400);
  const long = 'é'.repeat(105) + '.txt';   // 214 bytes: within the 200-character limit, too long to carry a suffix
  const r3 = await s.put('/' + long, 'data');
  assert.equal(r3.status, 400);
  assert.deepEqual(await r3.json(), { error: 'file name too long' });
  assert.deepEqual(fs.readdirSync(s.root), []);
  // an ordinary upload without an id is unchanged
  assert.equal((await s.put('/ok.txt', 'hello')).status, 200);
  assert.equal(fs.readFileSync(path.join(s.root, 'ok.txt'), 'utf8'), 'hello');
});

test('a name that ends in an upload id is refused, so it cannot touch a live partial', async () => {
  const s = await start();
  const buf = crypto.randomBytes(500000), id = newId();
  await dropAfter(s, 'x', id, buf, 1, 0, 200000);
  const h = await held(s, 'x', id, buf.length, 1);
  const before = fs.readFileSync(partFile(s, 'x', id));
  for (const hex of [id, id.toUpperCase()]) {
    const r = await s.put('/x.' + hex, 'evil');
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: 'bad filename' });
    const r2 = await raw(s, 'PUT', `/api/upload/x.${hex}${query(newId(), 4, 1)}`, { body: Buffer.from('evil') });
    assert.equal(r2.status, 400);
  }
  assert.ok(fs.readFileSync(partFile(s, 'x', id)).equals(before));
  assert.equal(before.length, h);
});

test('a first PUT that finds a file at its partial name leaves it alone and answers 404', async () => {
  const s = await start();
  const id = newId(), buf = crypto.randomBytes(1000);
  fs.writeFileSync(partFile(s, 'p.bin', id), 'planted');
  const r = await raw(s, 'PUT', `/api/upload/p.bin${query(id, buf.length, 1)}`, { body: buf });
  assert.equal(r.status, 404);
  assert.deepEqual(r.json, { error: 'unknown upload' });
  assert.equal(fs.readFileSync(partFile(s, 'p.bin', id), 'utf8'), 'planted');
  assert.ok(!fs.existsSync(partFile(s, 'p.bin', id) + '.json'));
  assert.ok(!r.text.includes(id));
});

// --- hiding, restarts, sweeping -----------------------------------------------
const HOUR = 3600e3;
const exited = (s) => new Promise((r) => (s.proc.exitCode !== null ? r(s.proc.exitCode) : s.proc.once('exit', r)));
function seedPair(root, rel, id, over = {}, { part = 'abcde', side = true } = {}) {
  const dir = path.join(root, path.dirname(rel)), name = path.basename(rel);
  fs.mkdirSync(dir, { recursive: true });
  if (part !== false) fs.writeFileSync(path.join(dir, `${name}.${id}.part`), part);
  if (side) fs.writeFileSync(path.join(dir, `${name}.${id}.part.json`), JSON.stringify({
    v: 1, id, path: '/' + rel, name, size: 10, lastModified: 5, created: Date.now(), lastActivity: Date.now(),
    resumes: 0, mode: null, state: 'open', ...over }));
}
const post = (s, p, body) => s.call(p, { method: 'POST', body: JSON.stringify(body) });

test('a partial survives a server kill and the upload finishes after the restart', async () => {
  const s1 = await start();
  const buf = crypto.randomBytes(2 * MB), id = newId(), lm = 42;
  await dropAfter(s1, 'r.bin', id, buf, lm, 0, 900000);
  const h = await held(s1, 'r.bin', id, buf.length, lm);
  assert.ok(h > 0 && h < buf.length);
  s1.proc.kill('SIGKILL');
  await exited(s1);
  const s2 = await start({}, s1.dir);
  assert.equal(await held(s2, 'r.bin', id, buf.length, lm), h);
  const r = await putRaw(s2, 'r.bin', id, buf.subarray(h), lm, { offset: h });
  assert.equal(r.status, 200, r.text);
  assert.equal(sha(fs.readFileSync(path.join(s2.root, 'r.bin'))), sha(buf));
  assert.deepEqual(leftovers(s2), []);
});

test('startup keeps only the valid fresh pair, and prints no upload id', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-')); dirs.push(dir);
  const root = path.join(dir, 'files'), fresh = newId();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'old.part'), 'x');
  seedPair(root, 'orphan.bin', newId(), {}, { part: false });
  seedPair(root, 'expired.bin', newId(), { lastActivity: Date.now() - 25 * HOUR });
  seedPair(root, 'fresh.bin', fresh);
  const s = await start({}, dir);
  assert.deepEqual(leftovers(s).sort(), [`fresh.bin.${fresh}.part`, `fresh.bin.${fresh}.part.json`].sort());
  const h = await head(s, 'fresh.bin', fresh, 10, 5);
  assert.equal(h.status, 200);
  assert.equal(h.headers['x-upload-offset'], '5');
  assert.match(s.output(), /removed stale partial upload: \/old\.part/);
  assert.doesNotMatch(s.output(), /[0-9a-f]{32}/i);
});

test('the sweep removes an expired partial while running, and leaves no id in any output', async () => {
  // Test-only knobs: a short TTL (fractions of an hour are accepted) and sweep period.
  const s = await start({ PARTIAL_TTL_HOURS: '0.0004', PARTIAL_SWEEP_MS: '250' });
  const buf = crypto.randomBytes(400000), id = newId();
  await dropAfter(s, 'sw.bin', id, buf, 1, 0, 100000);
  await held(s, 'sw.bin', id, buf.length, 1);
  for (let i = 0; i < 60 && leftovers(s).length; i++) await sleep(100);
  assert.deepEqual(leftovers(s), []);
  assert.equal((await head(s, 'sw.bin', id, buf.length, 1)).status, 404);
  assert.match(s.output(), /removed expired partial upload: \/sw\.bin/);
  assert.doesNotMatch(s.output(), /[0-9a-f]{32}/i);
  assert.doesNotMatch(JSON.stringify(s.lines()), /[0-9a-f]{32}/i);
});

test('SIGTERM with nothing in flight exits promptly', async () => {
  const s = await start();
  const t0 = Date.now();
  s.proc.kill('SIGTERM');
  assert.equal(await exited(s), 0);
  assert.ok(Date.now() - t0 < 2000);
});

test('partials are hidden from list, zip, download, delete, rename, exists and mkdir', async () => {
  const s = await start();
  const buf = crypto.randomBytes(300000), id = newId();
  fs.mkdirSync(path.join(s.root, 'sub'));
  fs.writeFileSync(path.join(s.root, 'sub', 'keep.txt'), 'hi');
  fs.writeFileSync(path.join(s.root, 'old.part'), 'debris');
  fs.writeFileSync(path.join(s.root, 'big.PART'), 'debris');
  fs.writeFileSync(path.join(s.root, 'ok.txt'), 'ok');
  await dropAfter(s, 'sub/x.bin', id, buf, 1, 0, 100000);
  await held(s, 'sub/x.bin', id, buf.length, 1);
  const pn = `x.bin.${id}.part`, files = () => fs.readdirSync(path.join(s.root, 'sub')).sort();
  const before = files();
  assert.equal(before.length, 3);

  const names = async (dir) => (await (await s.call('/api/list?dir=' + dir)).json()).items.map((i) => i.name);
  assert.deepEqual(await names('/'), ['sub', 'ok.txt']);
  assert.deepEqual(await names('/sub'), ['keep.txt']);

  const z = await s.call('/api/zip', { method: 'POST', body: new URLSearchParams({ path: '/sub', dir: '/' }),
    headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const zb = Buffer.from(await z.arrayBuffer());
  assert.equal(z.status, 200);
  assert.ok(zb.includes('keep.txt'));
  assert.ok(!zb.includes('.part') && !zb.includes('x.bin'));

  for (const rel of [`/sub/${pn}`, `/sub/${pn}.json`, '/old.part', '/big.PART']) {
    const d = await s.call('/api/download' + rel);
    assert.equal(d.status, 404, rel);
    assert.deepEqual(await d.json(), { error: 'not found' });
    assert.equal((await post(s, '/api/delete', { target: rel })).status, 400, rel);
    assert.equal((await post(s, '/api/rename', { target: rel, name: 'zzz.txt' })).status, 400, rel);
    assert.equal((await s.call('/api/exists?path=' + encodeURIComponent(rel))).status, 400, rel);
  }
  for (const n of ['a.part', 'a.part.json', 'a.PART', 'a.part.json.tmp']) {
    const r = await post(s, '/api/rename', { target: '/ok.txt', name: n });
    assert.equal(r.status, 400, n);
    assert.ok((await r.json()).error, n);
  }
  assert.equal((await post(s, '/api/mkdir', { dir: '/', name: 'd.part' })).status, 400);
  assert.equal((await post(s, '/api/mkdir', { dir: '/', name: 'd.PART' })).status, 400);
  assert.deepEqual(files(), before);
  assert.ok(fs.existsSync(path.join(s.root, 'old.part')) && fs.existsSync(path.join(s.root, 'ok.txt')));
  assert.ok(!fs.existsSync(path.join(s.root, 'd.part')) && !fs.existsSync(path.join(s.root, 'a.part')));
  // the upload still works afterwards
  const h = await held(s, 'sub/x.bin', id, buf.length, 1);
  assert.equal((await putRaw(s, 'sub/x.bin', id, buf.subarray(h), 1, { offset: h })).status, 200);
});

test('a refused third partial is logged with its reason, and a finished one frees a slot', async () => {
  const s = await start({ PARTIAL_UPLOADS_MAX: '2' });
  const buf = crypto.randomBytes(300000), ids = [newId(), newId(), newId()];
  for (const id of ids.slice(0, 2)) { await dropAfter(s, 'a.bin', id, buf, 1, 0, 100000); await held(s, 'a.bin', id, buf.length, 1); }
  const r = await raw(s, 'PUT', `/api/upload/c.bin${query(ids[2], buf.length, 1)}`, { body: buf });
  assert.equal(r.status, 429);
  const rej = s.lines().filter((l) => l.action === 'upload' && l.result === 'rejected');
  assert.equal(rej.at(-1).reason, 'too many partial uploads');
  assert.doesNotMatch(JSON.stringify(s.lines()), /[0-9a-f]{32}/i);
  const h = await held(s, 'a.bin', ids[0], buf.length, 1);
  assert.equal((await putRaw(s, 'a.bin', ids[0], buf.subarray(h), 1, { offset: h })).status, 200);
  assert.equal((await raw(s, 'PUT', `/api/upload/c.bin${query(ids[2], buf.length, 1)}`, { body: buf })).status, 200);
});

test('a sweep frees a slot under the cap', async () => {
  const s = await start({ PARTIAL_UPLOADS_MAX: '1', PARTIAL_TTL_HOURS: '0.0004', PARTIAL_SWEEP_MS: '250' });
  const buf = crypto.randomBytes(300000), a = newId(), b = newId();
  await dropAfter(s, 'a.bin', a, buf, 1, 0, 100000);
  await held(s, 'a.bin', a, buf.length, 1);
  for (let i = 0; i < 60 && leftovers(s).length; i++) await sleep(100);
  assert.deepEqual(leftovers(s), []);
  assert.equal((await raw(s, 'PUT', `/api/upload/b.bin${query(b, buf.length, 1)}`, { body: buf })).status, 200);
});

test('zip never includes a partial, even when it is named directly', async () => {
  const s = await start();
  const buf = crypto.randomBytes(300000), id = newId();
  fs.mkdirSync(path.join(s.root, 'foo.part'));
  fs.writeFileSync(path.join(s.root, 'foo.part', 'inner.txt'), 'inner');
  fs.writeFileSync(path.join(s.root, 'old.part'), 'debris');
  fs.writeFileSync(path.join(s.root, 'x.PART'), 'debris');
  fs.writeFileSync(path.join(s.root, 'ok.txt'), 'ok');
  await dropAfter(s, 'x.bin', id, buf, 1, 0, 100000);
  await held(s, 'x.bin', id, buf.length, 1);
  const zip = (...paths) => s.call('/api/zip', { method: 'POST', body: new URLSearchParams([...paths.map((p) => ['path', p]), ['dir', '/']]),
    headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  for (const p of ['/old.part', '/x.PART', '/foo.part', `/x.bin.${id}.part`, `/x.bin.${id}.part.json`]) {
    const r = await zip(p);
    assert.equal(r.status, 404, p);
    assert.deepEqual(await r.json(), { error: 'nothing to download' });
  }
  const r = await zip('/old.part', '/ok.txt');
  assert.equal(r.status, 200);
  const zb = Buffer.from(await r.arrayBuffer());
  assert.ok(zb.includes('ok.txt') && !zb.includes('old.part') && !zb.includes('inner'));
});

test('finalising refuses to rename a part whose size no longer matches', async () => {
  const s = await start();
  const ic = await recordingIcap(1200);
  await scanner(s, ic.port);
  const buf = crypto.randomBytes(300000), id = newId();
  const pending = putRaw(s, 'g.bin', id, buf, 1);
  for (let i = 0; i < 100 && !ic.seen.reqmods; i++) await sleep(50);
  assert.equal(ic.seen.reqmods, 1);
  fs.truncateSync(partFile(s, 'g.bin', id), 1000);          // lost its tail while the scan ran
  const r = await pending;
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.error, 'resume mismatch');
  assert.equal(r.json.held, 1000);
  assert.ok(!fs.existsSync(path.join(s.root, 'g.bin')));
  assert.equal(await held(s, 'g.bin', id, buf.length, 1), 1000);   // kept, and can be resumed
  assert.doesNotMatch(r.text, /[0-9a-f]{32}/);
});

test('a sweep that races a resume never loses the start of the file', async () => {
  const s = await start({ PARTIAL_TTL_HOURS: '0.0004', PARTIAL_SWEEP_MS: '40' });
  const buf = crypto.randomBytes(600000), id = newId();
  await dropAfter(s, 'race.bin', id, buf, 1, 0, 200000);
  let bad = 0;
  for (let i = 0; i < 25; i++) {
    const h = await head(s, 'race.bin', id, buf.length, 1);
    if (h.status !== 200) break;                 // swept: gone entirely, which is fine
    const off = Number(h.headers['x-upload-offset']);
    const r = await putRaw(s, 'race.bin', id, buf.subarray(off), 1, { offset: off });
    if (r.status === 200 && sha(fs.readFileSync(path.join(s.root, 'race.bin'))) !== sha(buf)) bad++;
    if (r.status === 200) break;
    await sleep(30);
  }
  assert.equal(bad, 0);
});

test('a resumed upload logs one final line with the number of resumes, and a plain one logs none', async () => {
  const s = await start();
  const buf = crypto.randomBytes(3 * MB), id = newId(), lm = 77;
  await dropAfter(s, 'two.bin', id, buf, lm, 0, 1 * MB);
  const h1 = await held(s, 'two.bin', id, buf.length, lm);
  assert.ok(h1 > 0 && h1 < buf.length);
  await dropAfter(s, 'two.bin', id, buf, lm, h1, 1 * MB);
  const h2 = await held(s, 'two.bin', id, buf.length, lm);
  assert.ok(h2 > h1 && h2 < buf.length);
  // a refused resume (wrong offset) must not count
  assert.equal((await putRaw(s, 'two.bin', id, buf.subarray(h2 - 10), lm, { offset: h2 - 10 })).status, 409);
  let r = await putRaw(s, 'two.bin', id, buf.subarray(h2), lm, { offset: h2 });
  assert.equal(r.status, 200, r.text);
  // asking for the stored result again is not a resume and logs nothing
  r = await putRaw(s, 'two.bin', id, Buffer.alloc(0), lm, { offset: buf.length });
  assert.equal(r.status, 200);
  const ups = s.lines().filter((e) => e.action === 'upload' && e.result !== 'rejected');
  assert.equal(ups.length, 1);
  assert.equal(ups[0].resumed, 2);
  assert.equal(ups[0].path, '/two.bin');

  // one PUT with an id: no field at all; and no id at all: no field
  const small = crypto.randomBytes(1000);
  assert.equal((await putRaw(s, 'one.bin', newId(), small, 3)).status, 200);
  assert.equal((await s.put('/plain.bin', small)).status, 200);
  const all = s.lines().filter((e) => e.action === 'upload' && e.result !== 'rejected');
  assert.equal(all.length, 3);
  assert.ok(!('resumed' in all[1]) && !('resumed' in all[2]));
});

test('blocked and scan-error lines carry the resume count too', async () => {
  const s = await start();
  const buf = crypto.randomBytes(1 * MB);
  const run = async (name) => {
    const id = newId();
    await dropAfter(s, name, id, buf, 1, 0, 300000);
    const h = await held(s, name, id, buf.length, 1);
    return putRaw(s, name, id, buf.subarray(h), 1, { offset: h });
  };
  const a = await fakeIcap(BLOCK);
  await scanner(s, a.port);
  assert.equal((await run('bad.bin')).status, 422);
  const b = await fakeIcap(FAULT);
  await scanner(s, b.port, { failClosed: true });
  assert.equal((await run('err.bin')).status, 502);
  await scanner(s, b.port, { failClosed: false });
  assert.equal((await run('open.bin')).status, 200);
  // a blocked upload sent in one PUT has no field
  await scanner(s, a.port);
  assert.equal((await putRaw(s, 'one-bad.bin', newId(), buf, 1)).status, 422);
  const bl = s.lines().filter((e) => e.action === 'upload_blocked');
  assert.deepEqual(bl.map((e) => e.resumed), [1, undefined]);
  const er = s.lines().filter((e) => e.action === 'upload_scan_error');
  assert.deepEqual(er.map((e) => e.resumed), [1, 1]);
});

test('no upload id reaches the activity log, through successful and refused resumes', async () => {
  const s = await start();
  const buf = crypto.randomBytes(2 * MB), id = newId(), lm = 11, other = newId();
  await dropAfter(s, 'sec.bin', id, buf, lm, 0, 700000);
  const h = await held(s, 'sec.bin', id, buf.length, lm);
  await putRaw(s, 'sec.bin', other, buf.subarray(h), lm, { offset: h });          // unknown id
  await putRaw(s, 'sec.bin', id, buf.subarray(h - 5), lm, { offset: h - 5 });     // wrong offset
  await putRaw(s, 'other.bin', id, buf.subarray(h), lm, { offset: h });           // wrong path
  assert.equal((await putRaw(s, 'sec.bin', id, buf.subarray(h), lm, { offset: h })).status, 200);
  const log = fs.readFileSync(s.logFile, 'utf8');
  assert.ok(log.includes('"resumed":1'));
  assert.ok(!log.includes(id) && !log.includes(other));
});

// --- final review fixes ---------------------------------------------------------
test('HEAD still answers 200 with the full size once the upload has finished, and 404 for any other mismatch', async () => {
  const s = await start();
  const buf = crypto.randomBytes(5000), id = newId(), lm = 9;
  assert.equal((await putRaw(s, 'fin.bin', id, buf, lm)).status, 200);
  const ok = await head(s, 'fin.bin', id, buf.length, lm);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['x-upload-offset'], String(buf.length));
  assert.equal((await head(s, 'other.bin', id, buf.length, lm)).status, 404);
  assert.equal((await head(s, 'fin.bin', id, buf.length + 1, lm)).status, 404);
  assert.equal((await head(s, 'fin.bin', id, buf.length, lm + 1)).status, 404);
  assert.equal((await head(s, 'fin.bin', newId(), buf.length, lm)).status, 404);
  assert.equal((await head(s, 'fin.bin', id, buf.length, lm)).text, '');
});

test('a path that runs through a file is refused with 400 bad path, not "unknown upload"', async () => {
  const s = await start();
  fs.mkdirSync(s.root, { recursive: true });
  fs.writeFileSync(path.join(s.root, 'a'), 'i am a file');
  const buf = crypto.randomBytes(100), id = newId();
  const r = await putRaw(s, 'a/b.bin', id, buf, 1);
  assert.equal(r.status, 400);
  assert.deepEqual(r.json, { error: 'bad path' });
  assert.ok(!r.text.includes(id));
  assert.ok(s.lines().some((e) => e.action === 'upload' && e.result === 'rejected' && e.reason === 'bad path'));
  assert.doesNotMatch(JSON.stringify(s.lines()), /[0-9a-f]{32}/i);
  assert.equal(fs.readFileSync(path.join(s.root, 'a'), 'utf8'), 'i am a file');
  assert.deepEqual(leftovers(s), []);
  assert.equal((await head(s, 'a/b.bin', id, buf.length, 1)).status, 404);
});

test('only a PUT that continues a partial with bytes counts as a resume, including from offset 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-')); dirs.push(dir);
  const root = path.join(dir, 'files'), id0 = newId(), idE = newId();
  seedPair(root, 'zero.bin', id0, {}, { part: '' });                 // registered, nothing held
  seedPair(root, 'empty.bin', idE, {}, { part: 'abcdefghij' });      // everything held, only the result missing
  const s = await start({}, dir);
  const ten = Buffer.from('abcdefghij');
  assert.equal((await putRaw(s, 'zero.bin', id0, ten, 5)).status, 200);
  assert.equal((await putRaw(s, 'empty.bin', idE, Buffer.alloc(0), 5, { offset: 10 })).status, 200);
  const ups = s.lines().filter((e) => e.action === 'upload' && e.result !== 'rejected');
  assert.equal(ups.length, 2);
  assert.equal(ups.find((e) => e.path === '/zero.bin').resumed, 1);
  assert.ok(!('resumed' in ups.find((e) => e.path === '/empty.bin')));
});

// ---- eviction of idle partials at the cap ----
// PARTIAL_EVICT_IDLE_MS is a test-only knob (default 5 minutes). Seeded pairs
// carry an old lastActivity, so most of these need no waiting.
const MIN = 60 * 1000;
const sidecars = (s) => leftovers(s).filter((n) => n.endsWith('.json'));

test('at the cap the oldest idle partial is evicted and the new upload is accepted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-')); dirs.push(dir);
  const [oldest, newer] = [newId(), newId()];
  seedPair(path.join(dir, 'files'), 'older.bin', oldest, { lastActivity: Date.now() - 3 * 60 * MIN });
  seedPair(path.join(dir, 'files'), 'newer.bin', newer, { lastActivity: Date.now() - 20 * MIN });
  const s = await start({ PARTIAL_UPLOADS_MAX: '2' }, dir);
  const buf = crypto.randomBytes(1000);
  const r = await raw(s, 'PUT', `/api/upload/new.bin${query(newId(), buf.length, 1)}`, { body: buf });
  assert.equal(r.status, 200);
  assert.deepEqual(leftovers(s).sort(), [`newer.bin.${newer}.part`, `newer.bin.${newer}.part.json`].sort());
  assert.equal((await head(s, 'older.bin', oldest, 10, 5)).status, 404);
  assert.equal((await head(s, 'newer.bin', newer, 10, 5)).status, 200);
  assert.match(s.output(), /evicted idle partial upload: \/older\.bin/);
  assert.doesNotMatch(s.output(), /[0-9a-f]{32}/i);
  assert.doesNotMatch(JSON.stringify(s.lines()), /[0-9a-f]{32}/i);
});

test('a partial idle for less than the minimum is not evicted: 429', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-')); dirs.push(dir);
  const ids = [newId(), newId()];
  seedPair(path.join(dir, 'files'), 'a.bin', ids[0], { lastActivity: Date.now() - 1 * MIN });
  seedPair(path.join(dir, 'files'), 'b.bin', ids[1], { lastActivity: Date.now() - 2 * MIN });
  const s = await start({ PARTIAL_UPLOADS_MAX: '2' }, dir);
  const buf = crypto.randomBytes(1000);
  const r = await raw(s, 'PUT', `/api/upload/c.bin${query(newId(), buf.length, 1)}`, { body: buf });
  assert.equal(r.status, 429);
  assert.equal(sidecars(s).length, 2);
  assert.doesNotMatch(s.output(), /evicted/);
});

test('a partial with a request still open is never evicted, and with every slot busy the answer is 429', async () => {
  const s = await start({ PARTIAL_UPLOADS_MAX: '2', PARTIAL_EVICT_IDLE_MS: '1' });
  const buf = crypto.randomBytes(400000), ids = [newId(), newId(), newId()];
  const open = [];
  for (const id of ids.slice(0, 2)) open.push(await dropAfter(s, 'o.bin', id, buf, 1, 0, 100000, { keepOpen: true }));
  await sleep(300);
  const r = await raw(s, 'PUT', `/api/upload/p.bin${query(ids[2], buf.length, 1)}`, { body: buf });
  assert.equal(r.status, 429);
  assert.equal(sidecars(s).length, 2);
  for (const id of ids.slice(0, 2)) assert.equal((await head(s, 'o.bin', id, buf.length, 1)).status, 200);
  assert.doesNotMatch(s.output(), /evicted/);
  for (const q of open) q.destroy();
});

test('with one busy and one idle partial, only the idle one is evicted', async () => {
  const s = await start({ PARTIAL_UPLOADS_MAX: '2', PARTIAL_EVICT_IDLE_MS: '200' });
  const buf = crypto.randomBytes(400000), [busy, idle, third] = [newId(), newId(), newId()];
  await dropAfter(s, 'i.bin', idle, buf, 1, 0, 100000);
  await held(s, 'i.bin', idle, buf.length, 1);
  const open = await dropAfter(s, 'b.bin', busy, buf, 1, 0, 100000, { keepOpen: true });
  await sleep(400);
  const r = await raw(s, 'PUT', `/api/upload/t.bin${query(third, buf.length, 1)}`, { body: buf });
  assert.equal(r.status, 200);
  assert.equal((await head(s, 'i.bin', idle, buf.length, 1)).status, 404);
  assert.equal((await head(s, 'b.bin', busy, buf.length, 1)).status, 200);
  assert.equal((await putRaw(s, 'i.bin', idle, buf.subarray(100000), 1, { offset: 100000 })).status, 404);
  open.destroy();
});

test('two first PUTs at the cap at once never exceed it and never evict the same entry twice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-')); dirs.push(dir);
  const [idle, busy] = [newId(), newId()];
  seedPair(path.join(dir, 'files'), 'idle.bin', idle, { lastActivity: Date.now() - 60 * MIN });
  const s = await start({ PARTIAL_UPLOADS_MAX: '2' }, dir);
  const buf = crypto.randomBytes(400000);
  const open = [await dropAfter(s, 'busy.bin', busy, buf, 1, 0, 100000, { keepOpen: true })];
  await sleep(200);
  const [x, y] = [newId(), newId()];
  const statuses = await Promise.all([x, y].map((id) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', agent: false,
      path: `/api/upload/n-${id.slice(0, 4)}.bin${query(id, buf.length, 1)}`,
      headers: { 'user-agent': UA, 'content-length': buf.length } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0));
    setTimeout(() => resolve(0), 1500);       // the winner is still receiving: no answer yet
    req.write(buf.subarray(0, 1000)); open.push(req);
  })));
  assert.deepEqual(statuses.sort(), [0, 429]);
  assert.equal(sidecars(s).length, 2, 'the cap holds');
  assert.equal((await head(s, 'idle.bin', idle, 10, 5)).status, 404);
  assert.equal((await head(s, 'busy.bin', busy, buf.length, 1)).status, 200);
  assert.equal((s.output().match(/evicted idle partial upload/g) || []).length, 1);
  for (const q of open) q.destroy();
});

// --- no total limit on a request; idle uploads are cut -----------------------

test('the server has no total request limit but still bounds slow headers', async () => {
  const probe = path.join(os.tmpdir(), `pd-probe-${process.pid}-${Date.now()}.json`);
  const s = await start({ PROBE_FILE: probe, NODE_OPTIONS: `--import ${path.join(import.meta.dirname, 'support', 'probe-timeouts.mjs')}` });
  const p = JSON.parse(fs.readFileSync(probe, 'utf8'));
  fs.rmSync(probe, { force: true });
  assert.equal(p.requestTimeout, 0);
  assert.ok(p.headersTimeout > 0 && p.headersTimeout <= 60000, `headersTimeout ${p.headersTimeout}`);
  void s;
});

// Sends `chunks` pieces of `buf` with `gap` ms between them as one PUT.
function trickle(s, p, buf, chunks, gap, { stopAt = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', agent: false, path: p,
      headers: { 'user-agent': UA, 'content-length': buf.length } }, (res) => {
      const c = []; res.on('data', (d) => c.push(d));
      res.on('end', () => { const text = Buffer.concat(c).toString(); let j = null; try { j = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json: j, text }); });
    });
    req.on('error', reject);
    const step = Math.ceil(buf.length / chunks);
    let i = 0;
    const next = () => {
      if (i >= buf.length) return req.end();
      if (stopAt !== null && i >= stopAt) return;          // go silent, keep the socket open
      req.write(buf.subarray(i, i + step)); i += step;
      setTimeout(next, gap);
    };
    next();
  });
}

test('an upload that keeps trickling for longer than the idle limit still succeeds', async () => {
  const s = await start({ UPLOAD_IDLE_MS: '500' });
  const buf = crypto.randomBytes(8000), id = newId(), lm = 1700000000000;
  const t0 = Date.now();
  const r = await trickle(s, `/api/upload/slow.bin${query(id, buf.length, lm)}`, buf, 6, 250);
  assert.ok(Date.now() - t0 > 1000, 'took longer than the idle limit');
  assert.equal(r.status, 200, r.text);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'slow.bin'))), sha(buf));
  const r2 = await trickle(s, '/api/upload/slow2.bin', buf, 6, 250);       // plain, no id
  assert.equal(r2.status, 200, r2.text);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'slow2.bin'))), sha(buf));
});

test('a body that goes silent is cut; the partial is kept and the upload resumes', async () => {
  const s = await start({ UPLOAD_IDLE_MS: '500' });
  const buf = crypto.randomBytes(3 * MB), id = newId(), lm = 1700000000000;
  const req = await dropAfter(s, 'idle.bin', id, buf, lm, 0, MB, { keepOpen: true });
  const closed = await Promise.race([new Promise((r) => req.on('close', () => r(true))), sleep(2500).then(() => false)]);
  assert.equal(closed, true, 'the server cut the idle connection');
  const h = await held(s, 'idle.bin', id, buf.length, lm);
  assert.equal(h, MB);
  const r = await putRaw(s, 'idle.bin', id, buf.subarray(h), lm, { offset: h });
  assert.equal(r.status, 200, r.text);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'idle.bin'))), sha(buf));
  assert.deepEqual(leftovers(s), []);
});

test('a plain upload that goes silent is cut and leaves nothing behind', async () => {
  const s = await start({ UPLOAD_IDLE_MS: '500' });
  const buf = crypto.randomBytes(100000);
  const p = trickle(s, '/api/upload/plain-idle.bin', buf, 10, 20, { stopAt: 30000 });
  p.catch(() => {});
  await sleep(1800);
  assert.ok(!fs.existsSync(path.join(s.root, 'plain-idle.bin')));
  assert.deepEqual(leftovers(s), []);
  const ok = await s.put('/ok.bin', buf);
  assert.equal(ok.status, 200);
});

test('a long scan after the last byte is not cut by the idle limit', async () => {
  const ic = await recordingIcap(1500);
  const s = await start({ UPLOAD_IDLE_MS: '500' });
  await scanner(s, ic.port);
  const buf = crypto.randomBytes(20000), id = newId(), lm = 1700000000000;
  const first = putRaw(s, 'scan.bin', id, buf, lm);
  await sleep(400);
  // while it scans, the empty-body PUT waits on the same scan
  const second = putRaw(s, 'scan.bin', id, Buffer.alloc(0), lm, { offset: buf.length });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  assert.equal(a.json.scan, 'clean');
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'scan.bin'))), sha(buf));
});

// --- free space counts what open uploads still owe -------------------------

test('the free-space check counts the bytes promised to open uploads', async () => {
  const s = await start({ PIGEONDROP_TEST_FREE_BYTES: String(10 * MB) });
  const big = crypto.randomBytes(8 * MB), lm = 1700000000000;
  const idA = newId(), idB = newId();
  // A: 8 MB declared, 1 MB sent, then dropped. 10 MB free fits it.
  await dropAfter(s, 'a.bin', idA, big, lm, 0, 1 * MB);
  const hA = await held(s, 'a.bin', idA, big.length, lm);
  assert.ok(hA > 0 && hA < big.length, `held ${hA}`);
  // B: another 8 MB. A still owes about 7 MB, so 8 + 7 > 10: refused.
  const rB = await putRaw(s, 'b.bin', idB, big, lm);
  assert.equal(rB.status, 507, rB.text);
  assert.deepEqual(rB.json, { error: 'not enough free disk space' });
  assert.deepEqual(leftovers(s).filter((n) => n.startsWith('b.bin')), []);
  assert.ok(!JSON.stringify(s.lines()).includes(idB) && !s.output().includes(idB), 'no id in log or console');
  // A finishes and owes nothing: B is accepted.
  const rA = await putRaw(s, 'a.bin', idA, big.subarray(hA), lm, { offset: hA });
  assert.equal(rA.status, 200, rA.text);
  const rB2 = await putRaw(s, 'b.bin', idB, big, lm);
  assert.equal(rB2.status, 200, rB2.text);
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'b.bin'))), sha(big));
});

test('an upload does not count its own size twice, and a partial holding all its bytes owes nothing', async () => {
  // exactly as much free as the file: fits once, not counted against itself
  const s = await start({ PIGEONDROP_TEST_FREE_BYTES: String(8 * MB) });
  const big = crypto.randomBytes(8 * MB), lm = 1700000000000;
  const id = newId();
  await dropAfter(s, 'self.bin', id, big, lm, 0, 1 * MB);
  const h = await held(s, 'self.bin', id, big.length, lm);
  assert.ok(h > 0 && h < big.length, `held ${h}`);
  // a resume of the same upload is not a new admission and is never refused
  const r = await putRaw(s, 'self.bin', id, big.subarray(h), lm, { offset: h });
  assert.equal(r.status, 200, r.text);

  // a complete but unfinished partial (its scan is slow) owes nothing
  const ic = await recordingIcap(1500);
  const s2 = await start({ PIGEONDROP_TEST_FREE_BYTES: String(10 * MB) });
  await scanner(s2, ic.port);
  const one = crypto.randomBytes(8 * MB), small = crypto.randomBytes(3 * MB), id1 = newId(), id2 = newId();
  const first = putRaw(s2, 'slow.bin', id1, one, lm);
  for (let i = 0; i < 100 && ic.seen.reqmods === 0; i++) await sleep(50);
  assert.equal(ic.seen.reqmods, 1, 'the first upload is in its scan, every byte held');
  // 3 + 8 would not fit in 10 MB if the held 8 MB were still counted as owed
  const r2 = await putRaw(s2, 'small.bin', id2, small, lm);
  assert.equal(r2.status, 200, r2.text);
  assert.equal((await first).status, 200);
});

// --- disk full while writing -------------------------------------------------

test('disk full during a resumable upload answers 507, keeps the partial, and resumes once space is back', async () => {
  const s = await start({ PIGEONDROP_TEST_ENOSPC_AFTER: '300000' });
  const buf = crypto.randomBytes(MB), id = newId(), lm = 1700000000000;
  const r = await putRaw(s, 'full.bin', id, buf, lm);
  assert.equal(r.status, 507, r.text);
  assert.deepEqual(r.json, { error: 'not enough free disk space' });
  const h = await held(s, 'full.bin', id, buf.length, lm);
  assert.ok(h > 0 && h <= 300000, `held ${h}`);          // what reached the disk before it filled
  assert.equal(fs.statSync(partFile(s, 'full.bin', id)).size, h);
  const rej = s.lines().filter((l) => l.action === 'upload' && l.result === 'rejected');
  assert.deepEqual(rej.map((l) => l.reason), ['not enough free disk space']);
  assert.ok(!JSON.stringify(s.lines()).includes(id) && !s.output().includes(id), 'no id in log or console');
  // space is back (a restart without the fault): continue from the held bytes
  s.proc.kill(); await exited(s);
  const s2 = await start({}, s.dir);
  assert.equal(await held(s2, 'full.bin', id, buf.length, lm), h);
  const r2 = await putRaw(s2, 'full.bin', id, buf.subarray(h), lm, { offset: h });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(sha(fs.readFileSync(path.join(s2.root, 'full.bin'))), sha(buf));
  assert.deepEqual(leftovers(s2), []);
});

test('disk full during a plain upload answers 507 and leaves nothing behind', async () => {
  const s = await start({ PIGEONDROP_TEST_ENOSPC_AFTER: '300000' });
  const r = await raw(s, 'PUT', '/api/upload/plain-full.bin', { body: crypto.randomBytes(MB) });
  assert.equal(r.status, 507, r.text);
  assert.deepEqual(r.json, { error: 'not enough free disk space' });
  assert.ok(!fs.existsSync(path.join(s.root, 'plain-full.bin')));
  assert.deepEqual(leftovers(s), []);
  const rej = s.lines().filter((l) => l.action === 'upload' && l.result === 'rejected');
  assert.deepEqual(rej.map((l) => l.reason), ['not enough free disk space']);
});

// A write error that is not "disk full" answers 500 and then closes the
// connection, with its unread body, instead of leaving it open for ever.
async function brokenWriteCloses(p, where, env = { PIGEONDROP_TEST_WRITE_ERROR: 'EIO:100000' }, expect = 500) {
  const s = await start(env);
  const total = 3 * MB;
  const seen = await new Promise((resolve) => {
    const out = { status: null, closed: false };
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', agent: new http.Agent({ keepAlive: true }), path: p(s),
      headers: { 'user-agent': UA, 'content-length': total } }, (res) => { out.status = res.statusCode; res.resume(); });
    req.on('error', () => {});
    req.on('close', () => { out.closed = true; resolve(out); });
    req.on('socket', (sock) => sock.on('close', () => { out.closed = true; resolve(out); }));
    req.write(crypto.randomBytes(MB));                    // the rest never comes
    setTimeout(() => resolve(out), 3000);
  });
  assert.equal(seen.status, expect, where);
  assert.equal(seen.closed, true, where + ': the connection is closed, not left open');
  const t0 = Date.now();
  s.proc.kill('SIGTERM');
  await exited(s);
  assert.ok(Date.now() - t0 < 2500, 'SIGTERM drains promptly');
}

test('a write error mid-body (resumable) gets its answer and the connection is closed', async () => {
  await brokenWriteCloses((s) => `/api/upload/eio.bin${query(newId(), 3 * MB, 1700000000000)}`, 'resumable');
});

test('a write error mid-body (plain) gets its answer and the connection is closed', async () => {
  await brokenWriteCloses(() => '/api/upload/eio-plain.bin', 'plain');
});

test('an empty or malformed test fault knob is inert', async () => {
  const s = await start({ PIGEONDROP_TEST_ENOSPC_AFTER: '', PIGEONDROP_TEST_WRITE_ERROR: 'nonsense' });
  const r = await s.put('/inert.bin', crypto.randomBytes(1000));
  assert.equal(r.status, 200);
});

test('a 507 whose client stops sending is not left draining for ever', async () => {
  await brokenWriteCloses(() => '/api/upload/full-idle.bin', 'drain',
    { PIGEONDROP_TEST_ENOSPC_AFTER: '100000', UPLOAD_IDLE_MS: '500' }, 507);
});

test('refused delete, rename and mkdir never put an upload id in the activity log', async () => {
  const s = await start();
  const id = newId(), id2 = newId(), id3 = newId();
  fs.writeFileSync(path.join(s.root, 'plain.txt'), 'x');
  const post = (p, body) => s.call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/api/delete', { target: `/big.bin.${id}.part` })).status, 400);
  assert.equal((await post('/api/rename', { target: `/big.bin.${id}.part`, name: 'z.txt' })).status, 400);
  assert.equal((await post('/api/rename', { target: '/plain.txt', name: `new.${id2}.part` })).status, 400);
  assert.equal((await post('/api/mkdir', { dir: '/', name: `dir.${id3}.part` })).status, 400);
  const log = fs.readFileSync(s.logFile, 'utf8');
  assert.equal(s.lines().filter((l) => l.result === 'rejected').length, 4);
  for (const x of [id, id2, id3]) assert.ok(!log.includes(x), 'id in the log');
  assert.ok(!s.output().includes(id));
});

test('a part whose size no longer matches is never sent to the scanner', async () => {
  const s = await start();
  const ic = await recordingIcap();
  await scanner(s, ic.port);
  const buf = crypto.randomBytes(300000), id = newId(), lm = 21;
  const req = await dropAfter(s, 'short.bin', id, buf, lm, 0, 100000, { keepOpen: true });
  const done = new Promise((r) => req.on('response', (res) => {
    const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => r({ status: res.statusCode, json: JSON.parse(Buffer.concat(c).toString()) }));
  }));
  for (let i = 0; i < 100 && !(fs.existsSync(partFile(s, 'short.bin', id)) && fs.statSync(partFile(s, 'short.bin', id)).size >= 100000); i++) await sleep(50);
  fs.truncateSync(partFile(s, 'short.bin', id), 50000);       // lost its start while the body was still arriving
  req.end(buf.subarray(100000));
  const r = await done;
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'resume mismatch');
  assert.equal(r.json.held, 250000);
  assert.equal(ic.seen.reqmods, 0, 'a short part is not scanned');
  assert.ok(!fs.existsSync(path.join(s.root, 'short.bin')));
});

test('a finalise that fails after a clean scan is retried without scanning again', async () => {
  const s = await start();
  const ic = await recordingIcap();
  await scanner(s, ic.port);
  fs.mkdirSync(path.join(s.root, 'target.bin'));              // mode=replace cannot rename a file onto a directory
  const buf = crypto.randomBytes(200000), id = newId(), lm = 22;
  const r1 = await putRaw(s, 'target.bin', id, buf, lm, { mode: 'replace' });
  assert.equal(r1.status, 500, r1.text);
  assert.equal(ic.seen.reqmods, 1);
  assert.ok(fs.existsSync(partFile(s, 'target.bin', id)), 'the partial is kept');
  fs.rmdirSync(path.join(s.root, 'target.bin'));
  const r2 = await putRaw(s, 'target.bin', id, Buffer.alloc(0), lm, { offset: buf.length, mode: 'replace' });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.json.scan, 'clean');
  assert.equal(ic.seen.reqmods, 1, 'scanned exactly once in total');
  assert.equal(sha(fs.readFileSync(path.join(s.root, 'target.bin'))), sha(buf));
});

test('a clean verdict is not reused once the part changed', async () => {
  const s = await start();
  const ic = await recordingIcap();
  await scanner(s, ic.port);
  fs.mkdirSync(path.join(s.root, 'chg.bin'));
  const buf = crypto.randomBytes(200000), id = newId(), lm = 23;
  assert.equal((await putRaw(s, 'chg.bin', id, buf, lm, { mode: 'replace' })).status, 500);
  fs.rmdirSync(path.join(s.root, 'chg.bin'));
  const pf = partFile(s, 'chg.bin', id);
  const bytes = fs.readFileSync(pf); bytes[5] ^= 0xff;        // same size, different bytes and mtime
  await sleep(20);
  fs.writeFileSync(pf, bytes);
  const r = await putRaw(s, 'chg.bin', id, Buffer.alloc(0), lm, { offset: buf.length, mode: 'replace' });
  assert.equal(r.status, 200, r.text);
  assert.equal(ic.seen.reqmods, 2, 'changed bytes are scanned again');
});

test('after a drained 507 an idle keep-alive socket is still closed by the server', async () => {
  const s = await start({ PIGEONDROP_TEST_ENOSPC_AFTER: '100000', KEEP_ALIVE_MS: '800' });
  const total = 3 * MB;
  const agent = new http.Agent({ keepAlive: true });
  const t = await new Promise((resolve) => {
    const out = { status: null, answeredAt: 0, endedAt: 0, closedAt: 0 };
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', agent, path: '/api/upload/ka.bin',
      headers: { 'user-agent': UA, 'content-length': total } }, (res) => { out.status = res.statusCode; res.resume(); });
    req.on('error', () => {});
    req.on('socket', (sock) => sock.on('close', () => { out.closedAt = Date.now(); resolve(out); }));
    req.write(crypto.randomBytes(MB));
    // Send the rest only after the answer, so the body ends once the response is out.
    setTimeout(() => { out.endedAt = Date.now(); req.end(crypto.randomBytes(total - MB)); }, 700);
    setTimeout(() => resolve(out), 6000);
  });
  agent.destroy();
  assert.equal(t.status, 507);
  assert.ok(t.closedAt > 0, 'the idle socket was closed by the server');
  assert.ok(t.closedAt - t.endedAt < 3500, `closed ${t.closedAt - t.endedAt} ms after the body ended`);
});

// --- review fix round 1 ----------------------------------------------------------
test('a long partial-shaped name that gets cut at 300 characters still logs no id', async () => {
  const s = await start();
  const id = newId(), id2 = newId(), id3 = newId();
  const long = (i) => 'x'.repeat(262) + '.' + i + '.part';      // 300 characters cut the suffix
  fs.writeFileSync(path.join(s.root, 'plain.txt'), 'x');
  const post = (p, body) => s.call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await post('/api/delete', { target: '/' + long(id) });
  await post('/api/rename', { target: '/' + long(id), name: 'z.txt' });
  await post('/api/rename', { target: '/plain.txt', name: long(id2) });
  await post('/api/mkdir', { dir: '/', name: long(id3) });
  const log = fs.readFileSync(s.logFile, 'utf8');
  assert.ok(s.lines().filter((l) => l.result === 'rejected').length >= 3);
  for (const x of [id, id2, id3]) assert.ok(!log.includes(x), 'id in the log');
});

test('a fail-open skipped verdict is not reused: a retry under failClosed is refused', async () => {
  const s = await start();
  const ic = await fakeIcap(FAULT);
  await scanner(s, ic.port, { failClosed: false });
  fs.mkdirSync(path.join(s.root, 'sk.bin'));
  const buf = crypto.randomBytes(100000), id = newId(), lm = 31;
  assert.equal((await putRaw(s, 'sk.bin', id, buf, lm, { mode: 'replace' })).status, 500);
  await scanner(s, ic.port, { failClosed: true });
  fs.rmdirSync(path.join(s.root, 'sk.bin'));
  const r = await putRaw(s, 'sk.bin', id, Buffer.alloc(0), lm, { offset: buf.length, mode: 'replace' });
  assert.equal(r.status, 502, r.text);
  assert.ok(!fs.existsSync(path.join(s.root, 'sk.bin')), 'nothing published');
});

test('a partial-shaped directory in the path never puts an id in a denied upload line', async () => {
  const s = await start();
  const id = newId(), other = newId();
  const r = await putRaw(s, `d.${id}.part/x.bin`, other, Buffer.alloc(10), 5, { offset: 5 });
  assert.ok(r.status >= 400);
  const log = fs.readFileSync(s.logFile, 'utf8');
  assert.ok(!log.includes(id) && !log.includes(other), log);
});
