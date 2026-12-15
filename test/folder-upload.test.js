// Folder uploads: the strict upload route (folder=), the check that declares a
// run, the symlink guard and the caps in /api/config. Server runs as a child process.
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
  const base = `http://127.0.0.1:${port}`;
  const logFile = path.join(dir, 'state', 'activity.log');
  const call = (p, o = {}) => fetch(base + p, { ...o, headers: { 'user-agent': UA, ...o.headers } });
  const lines = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { dir, root: path.join(dir, 'files'), port, logFile, call, lines, proc, alive: () => proc.exitCode === null };
}

// A fake ICAP server that answers every scan with `reply` (204 means clean).
function icap(reply = 'ICAP/1.0 204 No Content\r\n\r\n') {
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      const he = buf.indexOf('\r\n\r\n');
      if (he === -1) return;
      const off = Number(/req-body=(\d+)/.exec(buf.subarray(0, he).toString('latin1'))[1]);
      if (!buf.includes('\r\n0\r\n\r\n', he + 4 + off)) return;
      buf = Buffer.alloc(0);
      sock.write(reply);
    });
  });
  servers.push(server);
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
}
const BLOCK = 'ICAP/1.0 200 OK\r\nX-Response-Info: Blocked\r\nX-Response-Desc: Malware found\r\n' +
  'X-Infection-Found: Type=0; Resolution=2; Threat=EICAR-Test;\r\nEncapsulated: res-hdr=0, res-body=10\r\n\r\n';
async function scanner(s, port) {
  const r = await s.call('/api/settings', { method: 'PUT', body: JSON.stringify({ icap: { enabled: true, host: '127.0.0.1', port } }) });
  assert.equal(r.status, 200);
}

after(() => {
  for (const p of procs) p.kill();
  for (const sv of servers) sv.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const newId = () => crypto.randomBytes(16).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The exact request-target goes on the wire: fetch would fold ".." and "\".
function raw(s, method, target, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const h = { 'user-agent': UA, ...headers };
    if (body !== null && h['content-length'] === undefined) h['content-length'] = body.length;
    const req = http.request({ host: '127.0.0.1', port: s.port, method, path: target, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const q = (id, size, lm, folder, extra = '') => `?id=${id}&size=${size}&lastModified=${lm}${folder ? `&folder=${folder}` : ''}${extra}`;
const putFile = (s, rel, buf, id, folder, extra = '', lm = 1000) =>
  raw(s, 'PUT', `/api/upload/${rel}${q(id, buf.length, lm, folder, extra)}`, buf);
const declare = (s, folder, files, extra = {}) => s.call('/api/folder-check', { method: 'POST', body: JSON.stringify({ dir: '/', files, folder, ...extra }) });
const split = (rel) => rel.split('/');
const walk = (d, out = []) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    e.isDirectory() ? walk(f, out) : out.push(f);
  }
  return out;
};
const names = (root) => walk(root).map((f) => path.relative(root, f)).sort();
const rejected = (s) => s.lines().filter((l) => l.action === 'upload' && l.result === 'rejected');

// --- config and the check ----------------------------------------------------

test('config reports the folder caps: defaults, and the environment overrides them', async () => {
  const a = await start();
  assert.deepEqual((await (await a.call('/api/config')).json()).folderUpload, { maxDepth: 16, maxFiles: 5000 });
  const b = await start({ FOLDER_UPLOAD_MAX_DEPTH: '3', FOLDER_UPLOAD_MAX_FILES: '7' });
  assert.deepEqual((await (await b.call('/api/config')).json()).folderUpload, { maxDepth: 3, maxFiles: 7 });
});

test('folder-check reports ok, exists and refused in one call and creates nothing', async () => {
  const s = await start();
  fs.mkdirSync(path.join(s.root, 'a'));
  fs.writeFileSync(path.join(s.root, 'a', 'old.txt'), 'x');
  // No run id: a run is one folder, and this call mixes tops on purpose.
  const r = await s.call('/api/folder-check', { method: 'POST', body: JSON.stringify({ dir: '/', files: [['a', 'old.txt'], ['new', 'deep', 'n.txt'], ['a', 'x.part'], ['..', 'x']] }) });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(j.files, [{ status: 'exists' }, { status: 'ok' },
    { status: 'refused', reason: 'bad filename' }, { status: 'refused', reason: 'bad path' }]);
  assert.equal(j.maxDepth, 16);
  assert.deepEqual(names(s.root), ['a/old.txt']);
  assert.ok(!fs.existsSync(path.join(s.root, 'new')));
});

test('folder-check refuses a second declaration of a run, and a malformed one', async () => {
  const s = await start();
  const id = newId();
  assert.equal((await declare(s, id, [['a.txt']])).status, 200);
  const again = await declare(s, id, [['a.txt']]);
  assert.equal(again.status, 400);
  assert.equal((await again.json()).error, 'folder upload already declared');
  assert.equal((await declare(s, 'nope', [['a.txt']])).status, 400);
  assert.equal((await declare(s, newId(), [['a.txt'], 'b.txt'])).status, 400);
  assert.equal((await declare(s, newId(), [['a.txt']], { mode: 'keep' })).status, 400);
});

// --- the strict route ---------------------------------------------------------

test('a nested file in a declared run creates its folders and arrives byte for byte', async () => {
  const s = await start();
  const folder = newId(), buf = crypto.randomBytes(200 * 1024);
  await declare(s, folder, [split('a/b/c.txt')]);
  const r = await putFile(s, 'a/b/c.txt', buf, newId(), folder);
  assert.equal(r.status, 200);
  assert.equal(r.json.name, 'c.txt');
  assert.ok(fs.readFileSync(path.join(s.root, 'a', 'b', 'c.txt')).equals(buf));
  assert.deepEqual(names(s.root), ['a/b/c.txt']);
});

test('an existing file is a 409 and untouched without a mode; replace overwrites it', async () => {
  const s = await start();
  fs.mkdirSync(path.join(s.root, 'a'));
  fs.writeFileSync(path.join(s.root, 'a', 'f.txt'), 'old');
  const folder = newId();
  await declare(s, folder, [split('a/f.txt')]);
  const r = await putFile(s, 'a/f.txt', Buffer.from('new!'), newId(), folder);
  assert.equal(r.status, 409);
  assert.equal(fs.readFileSync(path.join(s.root, 'a', 'f.txt'), 'utf8'), 'old');
  const r2 = await putFile(s, 'a/f.txt', Buffer.from('new!'), newId(), folder, '&mode=replace');
  assert.equal(r2.status, 200);
  assert.equal(fs.readFileSync(path.join(s.root, 'a', 'f.txt'), 'utf8'), 'new!');
});

test('a blocked file is a 422, and neither the file nor a .part is left', async () => {
  const s = await start();
  await scanner(s, await icap(BLOCK));
  const folder = newId();
  await declare(s, folder, [split('a/b/bad.bin')]);
  const r = await putFile(s, 'a/b/bad.bin', Buffer.from('payload'), newId(), folder);
  assert.equal(r.status, 422);
  assert.equal(r.json.error, 'blocked');
  assert.ok(!fs.existsSync(path.join(s.root, 'a', 'b', 'bad.bin')));
  assert.deepEqual(names(s.root), []);
});

test('odd paths are refused with a 400, written nowhere and logged', async () => {
  const s = await start();
  const folder = newId();
  await declare(s, folder, [['ok.txt']]);
  const odd = ['a/..%2fx', 'a/%2e%2e/x', 'a%2Fb', 'a\\b', 'a/%5Cb', 'x.part', 'a/%252e%252e/x',
    Array(18).join('d/') + 'f.txt', 'a/b%zz', 'undeclared.txt'];
  let n = 0;
  for (const rel of odd) {
    const r = await raw(s, 'PUT', `/api/upload/${rel}${q(newId(), 2, 1, folder)}`, Buffer.from('hi'));
    assert.equal(r.status, 400, `${rel} -> ${r.status} ${r.text}`);
    assert.equal(rejected(s).length, ++n, rel);
  }
  assert.ok(s.alive());
  assert.deepEqual(names(s.root), []);
  assert.deepEqual(names(s.dir).filter((f) => f.startsWith('files/')), []);
  assert.ok(!fs.existsSync(path.join(s.dir, 'x')));
});

test('a folder request whose path is not under /api/upload/ once folded is refused', async () => {
  const s = await start();
  const folder = newId();
  await declare(s, folder, [['x.txt']]);
  for (const target of [`/api/upload/../upload/x.txt${q(newId(), 2, 1, folder)}`, `/api/%2e%2e/api/upload/x.txt${q(newId(), 2, 1, folder)}`]) {
    const r = await raw(s, 'PUT', target, Buffer.from('hi'));
    assert.equal(r.status, 400, target);
  }
  assert.deepEqual(names(s.root), []);
});

test('a folder request without an id, or with an unknown run, is refused', async () => {
  const s = await start();
  const folder = newId();
  await declare(s, folder, [['a.txt']]);
  let r = await raw(s, 'PUT', `/api/upload/a.txt?folder=${folder}`, Buffer.from('hi'));
  assert.equal(r.status, 400);
  r = await putFile(s, 'a.txt', Buffer.from('hi'), newId(), newId());
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'unknown folder upload');
  assert.deepEqual(names(s.root), []);
});

test('a HEAD with an odd path under folder= is a bare 400', async () => {
  const s = await start();
  const r = await raw(s, 'HEAD', `/api/upload/a/..%2fx${q(newId(), 2, 1, newId())}`);
  assert.equal(r.status, 400);
  assert.equal(r.text, '');
});

test('a finished path cannot be sent again under a new upload id', async () => {
  const s = await start();
  const folder = newId();
  await declare(s, folder, [['a.txt']]);
  assert.equal((await putFile(s, 'a.txt', Buffer.from('one'), newId(), folder)).status, 200);
  const r = await putFile(s, 'a.txt', Buffer.from('two'), newId(), folder, '&mode=replace');
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'already uploaded in this folder upload');
  assert.equal(fs.readFileSync(path.join(s.root, 'a.txt'), 'utf8'), 'one');
});

test('a folder that is a symlink out of the root, or a file, is refused and nothing is written', async () => {
  const s = await start();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-out-'));
  dirs.push(outside);
  const folder = newId();
  // Declared while the paths were still free, then swapped for the real thing.
  // (Under one top folder, since a run is one folder.)
  await declare(s, folder, [split('top/link/x.txt'), split('top/f/x.txt'), split('top/ok/y.txt')]);
  fs.mkdirSync(path.join(s.root, 'top'));
  fs.symlinkSync(outside, path.join(s.root, 'top', 'link'));
  fs.writeFileSync(path.join(s.root, 'top', 'f'), 'a file');
  for (const rel of ['top/link/x.txt', 'top/f/x.txt']) {
    const r = await putFile(s, rel, Buffer.from('hi'), newId(), folder);
    assert.equal(r.status, 400, rel);
    assert.equal(r.json.error, 'bad path');
  }
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(names(s.root), ['top/f', 'top/link']);
  // The check refuses the same paths up front.
  const c = await (await declare(s, newId(), [split('top/link/x.txt'), split('top/f/x.txt')])).json();
  assert.deepEqual(c.files.map((f) => f.status), ['refused', 'refused']);
  // A symlink that stays inside the root is fine.
  fs.mkdirSync(path.join(s.root, 'real'));
  fs.symlinkSync(path.join(s.root, 'real'), path.join(s.root, 'top', 'ok'));
  assert.equal((await putFile(s, 'top/ok/y.txt', Buffer.from('hi'), newId(), folder)).status, 200);
});

// --- the plain route is as it was ----------------------------------------------

test('without folder= the odd paths behave exactly as they always did', async () => {
  const s = await start();
  // What main answered for each, in this order, on an empty root.
  const expect = [
    ['a/..%2fx', 200], ['a/%2e%2e/x', 409], ['a%2Fb', 200], ['a\\b', 409],
    ['x.part', 400], ['d/x.part', 400],
  ];
  for (const [rel, status] of expect) {
    const r = await raw(s, 'PUT', `/api/upload/${rel}`, Buffer.from('hi'));
    assert.equal(r.status, status, rel);
  }
  assert.equal((await raw(s, 'PUT', '/api/upload/' + Array(18).join('d/') + 'f.txt', Buffer.from('hi'))).status, 200);
  assert.deepEqual(names(s.root), ['a/b', 'd/d/d/d/d/d/d/d/d/d/d/d/d/d/d/d/d/f.txt', 'x']);
  assert.equal(rejected(s).length, 4);   // two exists, two bad filename
});

test('a plain nested upload with no id still creates its folders', async () => {
  const s = await start();
  const r = await raw(s, 'PUT', '/api/upload/p/q/r.txt', Buffer.from('plain'));
  assert.equal(r.status, 200);
  assert.equal(fs.readFileSync(path.join(s.root, 'p', 'q', 'r.txt'), 'utf8'), 'plain');
});

// --- resume, replay and the caps -----------------------------------------------

test('a folder upload resumes: HEAD with folder= says how much arrived, the rest completes it', async () => {
  const s = await start();
  const folder = newId(), id = newId(), buf = crypto.randomBytes(300 * 1024), lm = 55;
  await declare(s, folder, [split('r/big.bin')]);
  const half = 120 * 1024;
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT',
      path: `/api/upload/r/big.bin${q(id, buf.length, lm, folder)}`,
      headers: { 'user-agent': UA, 'content-length': buf.length } });
    req.on('error', () => {});
    req.write(buf.subarray(0, half), () => setTimeout(() => { req.destroy(); resolve(); }, 300));
  });
  let held = 0;
  for (let i = 0; i < 40 && !held; i++) {
    const h = await raw(s, 'HEAD', `/api/upload/r/big.bin${q(id, buf.length, lm, folder)}`);
    if (h.status === 200 && Number(h.headers['x-upload-offset']) > 0) held = Number(h.headers['x-upload-offset']);
    else await sleep(100);
  }
  assert.ok(held > 0 && held <= half);
  const r = await raw(s, 'PUT', `/api/upload/r/big.bin${q(id, buf.length, lm, folder, `&offset=${held}`)}`, buf.subarray(held));
  assert.equal(r.status, 200);
  assert.ok(fs.readFileSync(path.join(s.root, 'r', 'big.bin')).equals(buf));
  assert.deepEqual(names(s.root), ['r/big.bin']);
});

test('a replay of a finished upload id still gets its stored answer', async () => {
  const s = await start();
  const folder = newId(), id = newId(), buf = Buffer.from('finished');
  await declare(s, folder, [['a.txt']]);
  const first = await putFile(s, 'a.txt', buf, id, folder);
  assert.equal(first.status, 200);
  const h = await raw(s, 'HEAD', `/api/upload/a.txt${q(id, buf.length, 1000, folder)}`);
  assert.equal(h.headers['x-upload-state'], 'saved');
  const again = await raw(s, 'PUT', `/api/upload/a.txt${q(id, buf.length, 1000, folder, `&offset=${buf.length}`)}`, Buffer.alloc(0));
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, first.json);
});

test('the cap holds through continuations: a finished file, another path or a new run are all refused', async () => {
  const s = await start({ FOLDER_UPLOAD_MAX_FILES: '2' });
  const folder = newId();
  assert.equal((await declare(s, folder, [['t', 'a.txt'], ['t', 'b.txt']])).status, 200);
  const ids = [newId(), newId()];
  assert.equal((await putFile(s, 't/a.txt', Buffer.from('a'), ids[0], folder)).status, 200);
  assert.equal((await putFile(s, 't/b.txt', Buffer.from('b'), ids[1], folder)).status, 200);
  for (const rel of ['t/a.txt', 't/b.txt', 't/c.txt']) {
    const r = await putFile(s, rel, Buffer.from('z'), newId(), folder, '&mode=replace');
    assert.equal(r.status, 400, rel);
  }
  assert.equal((await declare(s, folder, [['t', 'a.txt']])).status, 400);
  assert.equal((await declare(s, newId(), [['t', 'a.txt'], ['t', 'b.txt'], ['t', 'c.txt']])).status, 400);
  assert.deepEqual(names(s.root), ['t/a.txt', 't/b.txt']);
  assert.equal(fs.readFileSync(path.join(s.root, 't', 'a.txt'), 'utf8'), 'a');
});

test('a blocked file counts as sent: the same path is not accepted again', async () => {
  const s = await start();
  await scanner(s, await icap(BLOCK));
  const folder = newId();
  await declare(s, folder, [['bad.bin']]);
  assert.equal((await putFile(s, 'bad.bin', Buffer.from('x'), newId(), folder)).status, 422);
  const r = await putFile(s, 'bad.bin', Buffer.from('x'), newId(), folder);
  assert.equal(r.status, 400);
});

// --- an id is a replay only when resumable says so ---------------------------------

test('a finished id with a different size or lastModified is a new upload and needs the run to allow it', async () => {
  const s = await start();
  const folder = newId(), id = newId();
  await declare(s, folder, [['x.txt']]);
  assert.equal((await putFile(s, 'x.txt', Buffer.from('abc'), id, folder)).status, 200);
  const sizeDiff = await putFile(s, 'x.txt', Buffer.from('abcde'), id, folder, '&mode=replace');
  assert.equal(sizeDiff.status, 400);
  const lmDiff = await putFile(s, 'x.txt', Buffer.from('abc'), id, folder, '&mode=replace', 2000);
  assert.equal(lmDiff.status, 400);
  assert.equal(fs.readFileSync(path.join(s.root, 'x.txt'), 'utf8'), 'abc');
});

test('an id held by a plain upload cannot carry an undeclared path into a run', async () => {
  const s = await start();
  const folder = newId(), id = newId();
  await declare(s, folder, [['other.txt']]);
  const plain = await raw(s, 'PUT', `/api/upload/y.txt${q(id, 3, 1000)}`, Buffer.from('old'));
  assert.equal(plain.status, 200);
  const r = await putFile(s, 'y.txt', Buffer.from('four'), id, folder, '&mode=replace');
  assert.equal(r.status, 400);
  assert.equal(fs.readFileSync(path.join(s.root, 'y.txt'), 'utf8'), 'old');
});

// 0 ms: gone right after the last byte, before the scan starts; 300 ms: gone during the scan.
for (const leaveAfter of [0, 300]) test(`a client that leaves ${leaveAfter} ms after the last byte still has its file counted as sent`, async () => {
  const s = await start();
  // A scanner that answers clean, but only after a while.
  const port = await new Promise((res) => {
    const server = net.createServer((sock) => {
      sock.on('error', () => {});
      let buf = Buffer.alloc(0);
      sock.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        if (!buf.includes('\r\n0\r\n\r\n')) return;
        buf = Buffer.alloc(0);
        setTimeout(() => sock.write('ICAP/1.0 204 No Content\r\n\r\n'), 1000);
      });
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => res(server.address().port));
  });
  await scanner(s, port);
  const folder = newId(), id = newId(), buf = Buffer.from('slow scan');
  await declare(s, folder, [['a.txt']]);
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT',
      path: `/api/upload/a.txt${q(id, buf.length, 1000, folder)}`,
      headers: { 'user-agent': UA, 'content-length': buf.length } });
    req.on('error', () => {});
    // Start the leave timer only once the server holds every byte, so the client
    // never leaves before its body has arrived.
    req.end(buf, async () => {
      for (let i = 0; i < 100; i++) {
        const h = await raw(s, 'HEAD', `/api/upload/a.txt${q(id, buf.length, 1000, folder)}`);
        if (Number(h.headers['x-upload-offset']) === buf.length || (h.headers['x-upload-state'] && h.headers['x-upload-state'] !== 'open')) break;
        await sleep(10);
      }
      setTimeout(() => { req.destroy(); resolve(); }, leaveAfter);
    });
  });
  // The scan is still running; wait until the file has been saved.
  for (let i = 0; i < 60 && !fs.existsSync(path.join(s.root, 'a.txt')); i++) await sleep(100);
  assert.ok(fs.existsSync(path.join(s.root, 'a.txt')));
  await sleep(100);
  const r = await putFile(s, 'a.txt', Buffer.from('again'), newId(), folder, '&mode=replace');
  assert.equal(r.status, 400);
  assert.equal(fs.readFileSync(path.join(s.root, 'a.txt'), 'utf8'), 'slow scan');
});

// --- the check's limits, and the closing summary -------------------------------

test('folder-check answers 413 over 1 MB and 400 over the file cap, creating nothing', async () => {
  const s = await start({ FOLDER_UPLOAD_MAX_FILES: '3' });
  const big = await s.call('/api/folder-check', { method: 'POST', body: JSON.stringify({ dir: '/', files: [['a.txt']], pad: 'x'.repeat(1024 * 1024) }) });
  assert.equal(big.status, 413);
  const over = await declare(s, newId(), [['a'], ['b'], ['c'], ['d']]);
  assert.equal(over.status, 400);
  assert.equal((await over.json()).error, 'too many files in one folder upload');
  assert.equal((await declare(s, newId(), [['t', 'a'], ['t', 'b'], ['t', 'c']])).status, 200);
  assert.deepEqual(names(s.root), []);
});

const done = (s, body) => s.call('/api/folder-done', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
const COUNTS = { files: 3, uploaded: 2, blocked: 1, skipped: 0, failed: 0, bytes: 1234, leftOut: 4 };
const doneRejected = (s) => s.lines().filter((l) => l.action === 'upload_folder' && l.result === 'rejected');

test('folder-done writes one upload_folder line with the counts and answers ok', async () => {
  const s = await start();
  const folder = newId();
  await declare(s, folder, [['d', 'a.txt'], ['d', 'b.txt'], ['d', 'c.txt']]);
  const r = await done(s, { folder, dir: '/', name: 'd', ...COUNTS });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  const l = s.lines().filter((x) => x.action === 'upload_folder');
  assert.equal(l.length, 1);
  assert.equal(l[0].path, '/d');
  for (const k of Object.keys(COUNTS)) if (k !== 'bytes') assert.equal(l[0][k], COUNTS[k]);
  assert.equal(l[0].bytes, 0);   // nothing was saved under this run, whatever the client said
  assert.equal(l[0].result, undefined);
  assert.equal(doneRejected(s).length, 0);
});

test('folder-done puts the folder under its directory in the logged path', async () => {
  const s = await start();
  fs.mkdirSync(path.join(s.root, 'up'));
  const folder = newId();
  await s.call('/api/folder-check', { method: 'POST', body: JSON.stringify({ dir: '/up', files: [['d', 'a.txt']], folder }) });
  assert.equal((await done(s, { folder, dir: '/up', name: 'd', ...COUNTS, files: 1, uploaded: 1, blocked: 0 })).status, 200);
  assert.equal(s.lines().find((x) => x.action === 'upload_folder').path, '/up/d');
});

test('folder-done refuses bad summaries with a 400 and a rejected line', async () => {
  const s = await start({ FOLDER_UPLOAD_MAX_FILES: '10' });
  const good = { dir: '/', name: 'd', ...COUNTS };
  const declared = async (n = 3) => {
    const folder = newId();
    await declare(s, folder, Array.from({ length: n }, (_, i) => ['d', `f${i}.txt`]));
    return folder;
  };
  const bad = [
    ['negative', { ...good, uploaded: -1 }],
    ['fraction', { ...good, leftOut: 1.5 }],
    ['string', { ...good, failed: '0' }],
    ['missing count', (({ leftOut, ...r }) => r)(good)],
    ['count over the cap', { ...good, files: 11 }],
    ['more sent than declared', { ...good, uploaded: 2, blocked: 1, skipped: 1 }],
    ['name with dots', { ...good, name: '../x' }],
    ['name with a slash', { ...good, name: 'a/b' }],
    ['partial name', { ...good, name: 'a.part' }],
    ['no name', (({ name, ...r }) => r)(good)],
    ['no dir', (({ dir, ...r }) => r)(good)],
    ['dir outside', { ...good, dir: { x: 1 } }],
  ];
  for (const [label, body] of bad) {
    const before = doneRejected(s).length;
    const r = await done(s, { folder: await declared(), ...body });
    assert.equal(r.status, 400, label);
    assert.equal((await r.json()).error, 'bad folder summary', label);
    assert.equal(doneRejected(s).length, before + 1, label);
  }
  const unknown = await done(s, { folder: newId(), ...good });
  assert.equal(unknown.status, 400);
  const noId = await done(s, { folder: 'nope', ...good });
  assert.equal(noId.status, 400);
  const notJson = await done(s, '{nope');
  assert.equal(notJson.status, 400);
  assert.equal(s.lines().filter((l) => l.action === 'upload_folder' && !l.result).length, 0);
  assert.equal(doneRejected(s).length, bad.length + 3);
});

test('folder-done closes a run once: a second done for it is refused', async () => {
  const s = await start();
  const folder = newId();
  await declare(s, folder, [['d', 'a.txt']]);
  const body = { folder, dir: '/', name: 'd', ...COUNTS, files: 1, uploaded: 1, blocked: 0 };
  assert.equal((await done(s, body)).status, 200);
  assert.equal((await done(s, body)).status, 400);
  assert.equal(s.lines().filter((l) => l.action === 'upload_folder' && !l.result).length, 1);
  assert.equal(doneRejected(s).length, 1);
});

test('the log after a full folder run never holds the run id or an upload id', async () => {
  const s = await start();
  const folder = newId(), ids = [newId(), newId()];
  await declare(s, folder, [['d', 'a.txt'], ['d', 'b.txt']]);
  assert.equal((await putFile(s, 'd/a.txt', Buffer.from('one'), ids[0], folder)).status, 200);
  assert.equal((await putFile(s, 'd/b.txt', Buffer.from('two'), ids[1], folder)).status, 200);
  const counts = { files: 2, uploaded: 2, blocked: 0, skipped: 0, failed: 0, bytes: 6, leftOut: 0 };
  assert.equal((await done(s, { folder, dir: '/', name: 'd', ...counts })).status, 200);
  // A refused summary must not echo the run id either.
  assert.equal((await done(s, { folder, dir: '/', name: 'd', ...counts })).status, 400);
  const text = fs.readFileSync(s.logFile, 'utf8');
  assert.ok(text.includes('"upload_folder"'));
  for (const id of [folder, ...ids]) assert.ok(!text.includes(id), id);
});

test('activity type uploads includes the folder line', async () => {
  const s = await start();
  const folder = newId();
  await declare(s, folder, [['d', 'a.txt']]);
  await done(s, { folder, dir: '/', name: 'd', ...COUNTS, files: 1, uploaded: 1, blocked: 0 });
  const j = await (await s.call('/api/activity?type=uploads')).json();
  assert.ok(j.items.some((e) => e.action === 'upload_folder' && e.path === '/d'));
});

// --- review fixes: a summary belongs to its run, and runs are not evicted while busy ----

test('folder-done logs the declared destination and the bytes the server saw, not the client figure', async () => {
  const s = await start();
  fs.mkdirSync(path.join(s.root, 'up'));
  const folder = newId();
  const files = [['d', 'a.txt'], ['d', 'b.txt'], ['d', 'c.txt']];
  await s.call('/api/folder-check', { method: 'POST', body: JSON.stringify({ dir: '/up', files, folder }) });
  assert.equal((await putFile(s, 'up/d/a.txt', Buffer.from('12345'), newId(), folder)).status, 200);
  assert.equal((await putFile(s, 'up/d/b.txt', Buffer.from('123'), newId(), folder)).status, 200);
  const { bytes, ...rest } = COUNTS;
  assert.equal((await done(s, { folder, dir: '/up', name: 'd', ...rest, bytes: 999999 })).status, 200);
  const l = s.lines().filter((x) => x.action === 'upload_folder');
  assert.equal(l.length, 1);
  assert.equal(l[0].path, '/up/d');
  assert.equal(l[0].bytes, 8);
});

test('folder-done accepts a summary without bytes', async () => {
  const s = await start();
  const folder = newId();
  await declare(s, folder, [['d', 'a.txt']]);
  const { bytes, ...rest } = COUNTS;
  assert.equal((await done(s, { folder, dir: '/', name: 'd', ...rest, files: 1, uploaded: 1, blocked: 0 })).status, 200);
});

test('folder-done refuses another destination, wrong totals and leftOut over the cap', async () => {
  const s = await start({ FOLDER_UPLOAD_MAX_FILES: '10' });
  fs.mkdirSync(path.join(s.root, 'up'));
  const good = { dir: '/', name: 'd', files: 3, uploaded: 2, blocked: 1, skipped: 0, failed: 0, bytes: 0, leftOut: 0 };
  const bad = [
    ['another name', { ...good, name: 'e' }],
    ['another dir', { ...good, dir: '/up' }],
    ['files fewer than declared', { ...good, files: 2 }],
    ['files more than declared', { ...good, files: 4 }],
    ['four outcomes over declared', { ...good, failed: 1 }],
    ['leftOut over the cap', { ...good, leftOut: 11 }],
  ];
  for (const [label, body] of bad) {
    const folder = newId();
    await declare(s, folder, [['d', 'a.txt'], ['d', 'b.txt'], ['d', 'c.txt']]);
    const before = doneRejected(s).length;
    const r = await done(s, { folder, ...body });
    assert.equal(r.status, 400, label);
    assert.equal((await r.json()).error, 'bad folder summary', label);
    assert.equal(doneRejected(s).length, before + 1, label);
  }
  assert.equal(s.lines().filter((l) => l.action === 'upload_folder' && !l.result).length, 0);
});

test('folder-check refuses a declaration with more than one top folder', async () => {
  const s = await start();
  for (const files of [[['a', 'x.txt'], ['b', 'y.txt']], [['a', 'x.txt'], ['y.txt']], []]) {
    const r = await declare(s, newId(), files);
    assert.equal(r.status, 400, JSON.stringify(files));
    assert.equal((await r.json()).error, 'bad files');
  }
});

test('64 fresh declarations do not cancel a run that is still uploading', async () => {
  const s = await start();
  const first = newId();
  await declare(s, first, [['d', 'a.txt']]);
  for (let i = 1; i < 64; i++) assert.equal((await declare(s, newId(), [['d', 'a.txt']])).status, 200);
  const over = await declare(s, newId(), [['d', 'a.txt']]);
  assert.equal(over.status, 429);
  assert.deepEqual(await over.json(), { error: 'too many folder uploads in progress' });
  assert.equal((await putFile(s, 'd/a.txt', Buffer.from('hi'), newId(), first)).status, 200);
});

test('folder-check with a run id reports ok, exists and refused under one top folder, and a refused path is not let in', async () => {
  const s = await start();
  fs.mkdirSync(path.join(s.root, 'a'));
  fs.writeFileSync(path.join(s.root, 'a', 'old.txt'), 'x');
  const folder = newId();
  const r = await declare(s, folder, [['a', 'old.txt'], ['a', 'new', 'n.txt'], ['a', 'x.part'], ['a', '..', 'x']]);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).files, [{ status: 'exists' }, { status: 'ok' },
    { status: 'refused', reason: 'bad filename' }, { status: 'refused', reason: 'bad path' }]);
  assert.equal((await putFile(s, 'a/x.part', Buffer.from('z'), newId(), folder)).status, 400);
  assert.equal((await putFile(s, 'a/new/n.txt', Buffer.from('z'), newId(), folder)).status, 200);
});

test('a declaration where nothing can be sent registers no run', async () => {
  const s = await start();
  const folder = newId();
  const r = await declare(s, folder, [['t', 'x.part'], ['t', '..', 'y']]);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).files.map((f) => f.status), ['refused', 'refused']);
  const p = await putFile(s, 't/ok.txt', Buffer.from('z'), newId(), folder);
  assert.equal(p.status, 400);
  assert.equal(p.json.error, 'unknown folder upload');
  assert.equal((await declare(s, folder, [['t', 'ok.txt']])).status, 200);   // the id was never taken
});
