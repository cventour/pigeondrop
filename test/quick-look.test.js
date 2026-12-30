// Quick look tests. The server runs as a child process against a temp folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VIEW_MAX, NO_PREVIEW, viewKind, imageMatches, previewText } from '../view.js';

const SERVER = path.join(import.meta.dirname, '..', 'server.js');
const UA = 'pigeon-test/1.0';
const procs = [], dirs = [];

const freePort = () => new Promise((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

async function start(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-'));
  dirs.push(dir);
  const files = path.join(dir, 'files');
  const port = await freePort();
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, REPO_ROOT: files, SETTINGS_FILE: path.join(dir, 'state', 'settings.json'),
           PORT: String(port), HOST: '127.0.0.1', QUICK_LOOK: 'on', ACTIVITY_LOG: 'on', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.push(proc);
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  await new Promise((res, rej) => {
    proc.stdout.on('data', (d) => { if (String(d).includes('serving')) res(); });
    proc.on('exit', () => rej(new Error('server exited: ' + err)));
  });
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  const base = `http://127.0.0.1:${port}`;
  const logFile = path.join(dir, 'state', 'activity.log');
  const call = (p, o = {}) => fetch(base + p, { ...o, headers: { 'user-agent': UA, ...o.headers } });
  const jpost = (p, body) => call(p, { method: 'POST', body: JSON.stringify(body) });
  const lines = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  // Lines written when a response closes can trail the client.
  const waitFor = async (pred) => {
    for (let i = 0; i < 100; i++) { const l = lines(); if (pred(l)) return l; await new Promise((r) => setTimeout(r, 50)); }
    return lines();
  };
  const put = (p, body, q = '') => call('/api/upload' + p + q, { method: 'PUT', body });
  return { dir, files, port, base, logFile, call, jpost, put, lines, waitFor, err: () => err, proc };
}

// Sends the raw bytes and returns what comes back until the server closes the
// connection or goes quiet.
const raw = (port, bytes) => new Promise((resolve) => {
  const sock = net.connect(port, '127.0.0.1');
  let got = '', timer;
  const done = () => { clearTimeout(timer); sock.destroy(); resolve(got); };
  const bump = () => { clearTimeout(timer); timer = setTimeout(done, 500); };
  sock.on('data', (d) => { got += d; bump(); });
  sock.on('close', done);
  sock.on('error', done);
  sock.write(bytes, bump);
});

after(() => {
  for (const p of procs) p.kill();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

test('every response says nosniff', async () => {
  const s = await start();
  // Reads the body so the connection is free for the next request.
  const check = async (status, p, o) => {
    const res = await s.call(p, o);
    await res.arrayBuffer();
    const what = `${o?.method || 'GET'} ${p}`;
    assert.equal(res.status, status, what);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', what);
    return res;
  };
  const page = await check(200, '/');
  assert.equal(page.headers.get('content-security-policy'), null);
  await check(200, '/csv.js');
  await check(200, '/api/config');
  await check(200, '/api/list?dir=/');
  await check(200, '/api/upload/a.txt', { method: 'PUT', body: 'hello' });
  await check(404, `/api/upload/a.txt?id=${'a'.repeat(32)}&size=5&lastModified=1`, { method: 'HEAD' });
  await check(400, '/api/upload/a.txt?id=nope&size=5&lastModified=1', { method: 'HEAD' });
  const dl = await check(200, '/api/download/a.txt');
  assert.match(dl.headers.get('content-disposition'), /^attachment/);
  await check(200, '/api/zip', { method: 'POST', body: new URLSearchParams({ dir: '/', path: '/a.txt' }) });
  await check(404, '/nope');
  await check(405, '/', { method: 'DELETE' });

  const reply = await raw(s.port, 'GET /%zz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.match(reply, /^x-content-type-options: nosniff\r$/im);
});

const TEXT_EXTS = `.log .txt .json .jsonl .ndjson .csv .tsv .conf .cfg .ini .md .markdown .yaml .yml .toml .sh .py
  .js .mjs .cjs .ts .css .sql .ps1 .eml .html .htm .xhtml .shtml .svg .xml .xsl .xslt .xsd .rss .atom .plist`.split(/\s+/);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

test('the preview limit and wording', () => {
  assert.equal(VIEW_MAX, 1048576);
  assert.equal(NO_PREVIEW, 'No preview, download it instead.');
});

test('the extension decides the kind of view', () => {
  for (const ext of TEXT_EXTS) {
    for (const name of ['a' + ext, 'A' + ext.toUpperCase()]) assert.deepEqual(viewKind(name), { kind: 'text' }, name);
  }
  for (const [ext, type] of Object.entries(IMAGE_TYPES)) {
    for (const name of ['a' + ext, 'a' + ext.toUpperCase()]) assert.deepEqual(viewKind(name), { kind: 'image', type }, name);
  }
  for (const name of ['a.zip', 'a.pdf', 'a.exe', 'README', 'a.svgz', 'a.log.gz', 'a.constructor', 'a.__proto__', 'a.']) {
    assert.equal(viewKind(name), null, name);
  }
});

test('an image has to start with its own signature', () => {
  const sigs = [
    ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff])],
    ['image/gif', Buffer.from('GIF87a')],
    ['image/gif', Buffer.from('GIF89a')],
    ['image/webp', Buffer.from('RIFF\x01\x02\x03\x04WEBP', 'latin1')],
  ];
  for (const [type, head] of sigs) {
    for (const other of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
      assert.equal(imageMatches(other, head), other === type, `${other} given ${type}`);
    }
    assert.equal(imageMatches(type, Buffer.alloc(0)), false, `${type} empty`);
    assert.equal(imageMatches(type, head.subarray(0, -1)), false, `${type} one byte short`);
  }
  assert.equal(imageMatches('image/webp', Buffer.from('RIFF\x01\x02\x03\x04WAVE', 'latin1')), false);
});

const bytes = (...parts) => Buffer.concat(parts.map((p) => Buffer.from(p)));

test('binary content has no preview', () => {
  assert.deepEqual(previewText(Buffer.alloc(0), false), { text: '', invalid: false });
  assert.equal(previewText(Buffer.from('a\0b'), false), null);
  for (const b of [0x01, 0x1f, 0x7f]) {
    assert.ok(previewText(bytes(Array(16).fill(b), 'some text'), false), `16 of ${b}`);
    assert.equal(previewText(bytes(Array(17).fill(b), 'some text'), false), null, `17 of ${b}`);
  }
  const kept = 'a\tb\nc\r\nd\fe' + '\x1b'.repeat(100);
  assert.deepEqual(previewText(Buffer.from(kept), false), { text: kept, invalid: false });
});

test('a character cut off by truncation is dropped', () => {
  for (const ch of ['\u20ac', '\u{1f426}']) {
    const whole = Buffer.from(ch);
    for (let n = 1; n < whole.length; n++) {
      const buf = bytes('price ', whole.subarray(0, n));
      assert.deepEqual(previewText(buf, true), { text: 'price ', invalid: false }, `${ch} ${n} truncated`);
      assert.deepEqual(previewText(buf, false), { text: 'price \ufffd', invalid: true }, `${ch} ${n} whole file`);
    }
  }
});

test('invalid UTF-8 is replaced and reported', () => {
  assert.deepEqual(previewText(Buffer.from('hello w\xf6rld', 'latin1'), false), { text: 'hello w\ufffdrld', invalid: true });
  for (const truncated of [false, true]) {
    assert.deepEqual(previewText(Buffer.from('a \ufffd b'), truncated), { text: 'a \ufffd b', invalid: false });
  }
  assert.deepEqual(previewText(bytes('\ufffd', [0xff], ' ok'), false), { text: '\ufffd\ufffd ok', invalid: true });
  assert.equal(previewText(Buffer.alloc(100, 0xff), false), null);
});

test('more than one character in four replaced has no preview', () => {
  assert.ok(previewText(bytes([0xff], 'abc'), false));
  assert.equal(previewText(bytes([0xff], 'ab'), false), null);
  // Characters, not UTF-16 units.
  assert.equal(previewText(bytes([0xff], '\u{1f426}\u{1f426}'), false), null);
});

test('a byte order mark stays in the text', () => {
  assert.deepEqual(previewText(Buffer.from('\ufeffa'), false), { text: '\ufeffa', invalid: false });
});
