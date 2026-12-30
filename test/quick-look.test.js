// Quick look tests. The server runs as a child process against a temp folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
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

// --- GET /api/view ---------------------------------------------------------

const CSP = "sandbox; default-src 'none'";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGES = {
  'a.png': ['image/png', bytes(PNG, 'png body')],
  'a.jpg': ['image/jpeg', bytes([0xff, 0xd8, 0xff, 0xe0], 'jpeg body')],
  'a.gif': ['image/gif', bytes('GIF89a', 'gif body')],
  'a.webp': ['image/webp', bytes('RIFF', [1, 2, 3, 4], 'WEBP', 'webp body')],
  'big.PNG': ['image/png', bytes(PNG, Buffer.alloc(3 * 1024 * 1024, 7))],
};

const put = (s, name, body) => fs.writeFileSync(path.join(s.files, name), body);
const view = async (s, p, o) => {
  const res = await s.call('/api/view' + p, o);
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
};
const secured = (headers, what) => {
  assert.equal(headers.get('x-content-type-options'), 'nosniff', what);
  assert.equal(headers.get('content-security-policy'), CSP, what);
  assert.equal(headers.get('cache-control'), 'no-store', what);
};
const views = (lines) => lines.filter((l) => l.action === 'view');

test('text is served as plain text', async () => {
  const s = await start();
  const texts = {
    'a.log': 'one\ntwo\n', 'A.TXT': '\ufeffupper \u03b1\u03b2\u03b3',
    'page.html': '<script>alert(1)</script>',
    'pic.svg': '<svg onload="alert(1)"><script>alert(2)</script></svg>',
    'feed.xml': '<?xml version="1.0"?><rss/>', 'notes.md': '# notes',
  };
  for (const [name, text] of Object.entries(texts)) {
    put(s, name, text);
    const r = await view(s, '/' + name);
    assert.equal(r.status, 200, name);
    assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8', name);
    assert.deepEqual(r.body, Buffer.from(text), name);
    secured(r.headers, name);
    assert.equal(r.headers.get('x-file-size'), String(Buffer.byteLength(text)), name);
    assert.equal(r.headers.get('x-preview-truncated'), 'false', name);
    assert.equal(r.headers.get('x-preview-invalid-utf8'), 'false', name);
  }
});

test('images are served with their verified type', async () => {
  const s = await start();
  for (const [name, [type, data]] of Object.entries(IMAGES)) {
    put(s, name, data);
    const r = await view(s, '/' + name);
    assert.equal(r.status, 200, name);
    assert.equal(r.headers.get('content-type'), type, name);
    assert.equal(r.headers.get('content-length'), String(data.length), name);
    assert.equal(r.headers.get('x-file-size'), String(data.length), name);
    assert.equal(r.body.equals(data), true, name);
    secured(r.headers, name);
  }
});

test('anything else gets no preview', async () => {
  const s = await start();
  const zip = bytes('PK', [3, 4, 0x14, 0, 0, 0, 0, 0], 'zipped-content');
  const files = {};
  for (const ext of ['png', 'jpg', 'gif', 'webp', 'txt', 'log']) files['z.' + ext] = zip;
  Object.assign(files, {
    'png-inside.jpg': bytes(PNG, 'png body'), 'empty.png': Buffer.alloc(0), 'short.png': PNG.subarray(0, 3),
    'a.zip': zip, 'a.pdf': Buffer.from('%PDF-1.7 pdf body'), 'README': Buffer.from('read me'),
    'a.svgz': Buffer.from('<svg/>'),
  });
  for (const [name, data] of Object.entries(files)) {
    put(s, name, data);
    const r = await view(s, '/' + name);
    assert.equal(r.status, 415, name);
    assert.equal(r.body.toString(), JSON.stringify({ error: NO_PREVIEW }), name);
    secured(r.headers, name);
    if (data.length) assert.equal(r.body.includes(data), false, name);
  }
});

test('truncation', async () => {
  const s = await start();
  const cases = [
    ['zero.txt', Buffer.alloc(0), 0, false],
    ['five.txt', Buffer.from('hello'), 5, false],
    ['max.txt', Buffer.alloc(VIEW_MAX, 'a'), VIEW_MAX, false],
    ['over.txt', Buffer.alloc(VIEW_MAX + 1, 'a'), VIEW_MAX, true],
    ['euro.txt', bytes(Buffer.alloc(VIEW_MAX - 1, 'a'), '\u20ac tail'), VIEW_MAX - 1, true],
  ];
  for (const [name, data, length, truncated] of cases) {
    put(s, name, data);
    const r = await view(s, '/' + name);
    assert.equal(r.status, 200, name);
    assert.equal(r.body.equals(data.subarray(0, length)), true, name);
    assert.equal(r.headers.get('x-file-size'), String(data.length), name);
    assert.equal(r.headers.get('x-preview-truncated'), String(truncated), name);
    assert.equal(r.headers.get('x-preview-invalid-utf8'), 'false', name);
  }
});

test('invalid UTF-8 is replaced and said so', async () => {
  const s = await start();
  put(s, 'latin.txt', Buffer.from('hello w\xf6rld', 'latin1'));
  const r = await view(s, '/latin.txt');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-preview-invalid-utf8'), 'true');
  assert.equal(r.body.toString(), 'hello w\ufffdrld');
});

test('paths answer exactly like download', async () => {
  const s = await start();
  const secret = 'SENTINEL-outside-the-folder';
  fs.writeFileSync(path.join(s.dir, 'secret.txt'), secret);
  fs.mkdirSync(path.join(s.files, 'sub'));
  const partials = ['x.part', 'x.PART', 'x.part.json', 'x.part.json.tmp'];
  // Written after the start, so the startup scan does not remove them.
  for (const name of partials) put(s, name, 'unfinished');
  // Sent raw, so the client cannot tidy a path before the server sees it.
  const ask = async (p) => {
    const reply = await raw(s.port, `GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    const at = reply.indexOf('\r\n\r\n');
    return { status: Number(reply.split(' ')[1]), head: reply.slice(0, at), body: reply.slice(at + 4), reply };
  };
  for (const x of ['../secret.txt', '..%2Fsecret.txt', '%2e%2e/secret.txt', '/etc/passwd', '%zz', '%00',
    'missing.txt', 'sub', '', ...partials]) {
    const [v, d] = [await ask('/api/view/' + x), await ask('/api/download/' + x)];
    assert.ok([400, 404].includes(v.status), `${x}: ${v.status}`);
    assert.equal(v.status, d.status, x);
    assert.deepEqual(JSON.parse(v.body), JSON.parse(d.body), x);
    assert.equal(v.reply.includes(secret), false, x);
    assert.equal(d.reply.includes(secret), false, x);
    // ".." segments are folded away before routing, so those never reach the view route.
    if (new URL('/api/view/' + x, 'http://x').pathname.startsWith('/api/view/')) {
      assert.match(v.head, /^content-security-policy: sandbox; default-src 'none'\r?$/im, x);
      assert.match(v.head, /^cache-control: no-store\r?$/im, x);
      assert.match(v.head, /^x-content-type-options: nosniff\r?$/im, x);
    }
  }
  // The other spellings of the route carry the headers too.
  for (const p of ['/api/view', '/api/%76iew/missing.txt']) secured((await s.call(p)).headers, p);
  assert.deepEqual(views(s.lines()), []);
});

test('names with spaces, punctuation and Greek letters open', async () => {
  const s = await start();
  for (const name of ['a b.txt', 'no #1.txt', 'why?.txt', '100%.txt', '\u03b1\u03b2\u03b3.txt']) {
    if (name.includes('?') && process.platform === 'win32') continue;
    put(s, name, 'body of ' + name);
    const r = await view(s, '/' + encodeURIComponent(name));
    assert.equal(r.status, 200, name);
    assert.equal(r.body.toString(), 'body of ' + name);
  }
});

test('a FIFO gets no preview and does not block', { skip: process.platform === 'win32' }, async () => {
  const s = await start();
  assert.equal(spawnSync('mkfifo', [path.join(s.files, 'pipe.txt')]).status, 0);
  const r = await view(s, '/pipe.txt', { signal: AbortSignal.timeout(10000) });
  assert.equal(r.status, 415);
  assert.equal(r.body.toString(), JSON.stringify({ error: NO_PREVIEW }));
});

test('an unreadable file does not reveal a host path',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const s = await start();
    for (const name of ['locked.txt', 'locked.png']) {
      put(s, name, 'hidden');
      fs.chmodSync(path.join(s.files, name), 0o000);
      const r = await view(s, '/' + name);
      assert.equal(r.status, 500, name);
      assert.deepEqual(JSON.parse(r.body), { error: 'could not read the file' }, name);
      assert.equal(r.body.includes(path.basename(s.dir)), false, name);
      secured(r.headers, name);
    }
    put(s, 'ok.txt', 'ok');
    await view(s, '/ok.txt');
    assert.deepEqual(views(await s.waitFor((l) => l.length)).map((l) => l.path), ['/ok.txt']);
  });

test('logging: one line per preview', async () => {
  const s = await start();
  fs.mkdirSync(path.join(s.files, 'sub'));
  put(s, 'sub/a.txt', 'CONTENTS-not-for-the-log');
  put(s, 'a.png', IMAGES['a.png'][1]);
  put(s, 'large.log', Buffer.alloc(VIEW_MAX + 10, 'a'));
  put(s, 'a.zip', 'zip');
  // Neither of these is a preview.
  await view(s, '/missing.txt');
  await view(s, '/sub');
  const want = [
    { path: '/sub/a.txt', size: 24, result: 'completed' },
    { path: '/a.png', size: IMAGES['a.png'][1].length, result: 'completed' },
    { path: '/large.log', size: VIEW_MAX + 10, result: 'completed', truncated: true },
    { path: '/a.zip', size: 3, result: 'no_preview' },
  ];
  for (let i = 0; i < want.length; i++) {
    await view(s, want[i].path);
    await s.waitFor((l) => l.length > i);
  }
  const got = s.lines().map(({ ts, ip, ua, ...rest }) => rest);
  assert.deepEqual(got, want.map((w) => ({ action: 'view', ...w })));
  const text = fs.readFileSync(s.logFile, 'utf8');
  assert.equal(text.includes('CONTENTS'), false);
  assert.equal(text.includes(path.basename(s.dir)), false);
  const { items } = await (await s.call('/api/activity?type=all')).json();
  assert.equal(views(items).length, want.length);
});

test('a client that leaves is logged as aborted', async () => {
  const s = await start();
  const size = 32 * 1024 * 1024;      // more than the socket buffers hold
  put(s, 'huge.png', PNG);
  fs.truncateSync(path.join(s.files, 'huge.png'), size);
  await new Promise((resolve, reject) => {
    const sock = net.connect(s.port, '127.0.0.1');
    sock.on('error', reject);
    sock.once('data', () => { sock.destroy(); resolve(); });
    sock.write('GET /api/view/huge.png HTTP/1.1\r\nHost: x\r\n\r\n');
  });
  const lines = views(await s.waitFor((l) => l.length));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].result, 'aborted');
  assert.equal(lines[0].size, size);
  assert.ok(lines[0].sent < size, `sent ${lines[0].sent}`);
});

test('a preview works without the activity log', async () => {
  const off = await start({ ACTIVITY_LOG: 'off' });
  put(off, 'a.txt', 'hi');
  assert.equal((await view(off, '/a.txt')).body.toString(), 'hi');
  assert.equal(fs.existsSync(off.logFile), false);

  const broken = await start();
  fs.mkdirSync(broken.logFile);
  put(broken, 'a.txt', 'hi');
  for (let i = 0; i < 2; i++) assert.equal((await view(broken, '/a.txt')).body.toString(), 'hi');
});

test('QUICK_LOOK=off turns previews off', async () => {
  for (const value of ['off', 'OFF']) {
    const s = await start({ QUICK_LOOK: value });
    put(s, 'a.txt', 'hi');
    assert.equal((await (await s.call('/api/config')).json()).quickLook, false, value);
    for (const p of ['/a.txt', '/missing.txt', '/../x']) {
      const r = await view(s, p);
      assert.equal(r.status, 404, value + p);
      assert.deepEqual(JSON.parse(r.body), { error: 'not found' }, value + p);
      if (p !== '/../x') secured(r.headers, value + p);
    }
    assert.deepEqual(s.lines(), [], value);
  }
  for (const value of [undefined, 'on', 'banana']) {
    const s = await start({ QUICK_LOOK: value });
    put(s, 'a.txt', 'hi');
    assert.equal((await (await s.call('/api/config')).json()).quickLook, true, String(value));
    assert.equal((await view(s, '/a.txt')).status, 200, String(value));
  }
});

// --- the panel's script ----------------------------------------------------
const CLIENT = path.join(import.meta.dirname, '..', 'public', 'quick-look.js');
const GONE = 'This file is no longer there.';
const NO_COPY = 'Could not copy to the clipboard.';
const js = (x) => JSON.parse(JSON.stringify(x));   // vm objects come from another realm

// Just enough of a DOM. textContent is only text, and innerHTML throws.
class El {
  constructor(tag, doc) {
    Object.assign(this, { tag, doc, kids: [], parent: null, own: '', attrs: {}, dataset: {}, className: '', hidden: false, disabled: false });
    const props = {};
    this.style = { props, setProperty: (k, v) => { props[k] = String(v); } };
  }
  set innerHTML(v) { throw new Error('innerHTML assigned'); }
  get textContent() { return this.own + this.kids.map((k) => k.textContent).join(''); }
  set textContent(v) { this.replaceChildren(); this.own = String(v); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  append(...kids) { for (const k of kids) { k.parent = this; this.kids.push(k); } }
  replaceChildren(...kids) { this.own = ''; this.kids = []; this.append(...kids); }
  remove() { if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this); this.parent = null; }
  focus() { this.doc.activeElement = this; }
  select() { this.focus(); this.doc.selected = this.value; }
  scrollIntoView(o) { this.scrolled = [...(this.scrolled || []), o.block]; }
  all(tag) { return this.kids.flatMap((k) => [...(k.tag === tag ? [k] : []), ...k.all(tag)]); }
}

function browser({ secure = true, copyOk = true } = {}) {
  const doc = { made: [], copied: [], activeElement: null, selected: null };
  doc.createElement = (tag) => { doc.made.push(tag); return new El(tag, doc); };
  doc.body = new El('body', doc);
  doc.execCommand = () => { if (copyOk) doc.copied.push(doc.selected); return copyOk; };
  const calls = [], made = [], revoked = [], timers = new Map();
  let timer = 0;
  const ctx = {
    document: doc, AbortController,
    window: { isSecureContext: secure },
    navigator: { clipboard: { writeText: async (t) => { if (!copyOk) throw new Error('denied'); doc.copied.push(t); } } },
    URL: { createObjectURL: () => { made.push('blob:' + made.length); return made.at(-1); }, revokeObjectURL: (u) => revoked.push(u) },
    // Replies are released by hand. An aborted request is left pending, so a test can answer it late.
    fetch: (url, opts) => new Promise((reply, fail) => calls.push({ url, opts, reply, fail })),
    setTimeout: (fn, ms) => { timers.set(++timer, { fn, ms }); return timer; },
    clearTimeout: (id) => timers.delete(id),
  };
  vm.runInNewContext(fs.readFileSync(CLIENT, 'utf8'), ctx);
  return { ctx, doc, calls, made, revoked, timers };
}

function panel(o) {
  const b = browser(o);
  const els = Object.fromEntries(['panel', 'name', 'meta', 'note', 'box', 'dl', 'copy', 'close', 'said'].map((k) => [k, new El(k, b.doc)]));
  els.panel.hidden = true;
  const changes = [], focused = [];
  const ql = b.ctx.makeQuickLook({ els, url: (full) => 'view:' + full, size: (n) => n + ' B',
    changed: (p) => changes.push(p), focusRow: (p) => focused.push(p) });
  const reply = (i, res) => b.calls[i].reply(res);
  // Opens a file and answers it.
  const show = async (name, res, bytes = 9) => {
    const done = ql.open('/' + name, name, bytes);
    reply(b.calls.length - 1, res);
    await done;
  };
  const says = () => ({ meta: els.meta.textContent, note: els.note.textContent });
  return { ...b, els, ql, changes, focused, reply, show, says };
}

const textReply = (body, { size = Buffer.byteLength(body), truncated = false, invalid = false } = {}) =>
  new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8', 'x-file-size': size,
    'x-preview-truncated': String(truncated), 'x-preview-invalid-utf8': String(invalid) } });
const imageReply = (type = 'image/png', size = 7) => new Response('picture', { headers: { 'content-type': type, 'x-file-size': size } });
const jsonReply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const settle = () => new Promise((r) => setImmediate(r));

test('lines: LF, CRLF, blanks and the final break', () => {
  const { ctx } = browser();
  for (const [text, want] of [
    ['', []], ['a', ['a']], ['a\n', ['a']], ['a\nb', ['a', 'b']], ['a\r\nb\r\n', ['a', 'b']],
    ['a\r\nb\nc', ['a', 'b', 'c']], ['\n', ['']], ['a\n\n', ['a', '']], ['\n\na\n\nb', ['', '', 'a', '', 'b']],
  ]) assert.deepEqual(js(ctx.quickLines(text)), want, JSON.stringify(text));
});

test('lines are drawn in blocks that keep blank lines', () => {
  const { ctx, doc } = browser();
  const box = new El('div', doc);
  ctx.drawLines(box, ['a', '']);
  assert.equal(box.style.props['--digits'], '1');
  const [block] = box.kids;
  assert.equal(block.className, 'ql-block');
  assert.equal(block.style.props['--n'], '2');
  const [num, text] = block.kids;
  assert.deepEqual([num.tag, num.className, num.getAttribute('aria-hidden'), num.textContent], ['pre', 'ql-num', 'true', '1\n2']);
  assert.deepEqual([text.tag, text.className, text.textContent], ['pre', 'ql-text', 'a\n\n']);
  ctx.drawLines(box, []);
  assert.equal(box.kids.length, 0);
});

test('the button is only for files, and only when switched on', () => {
  const { ctx } = browser();
  let opened = 0;
  const open = () => opened++;
  assert.equal(ctx.quickLookButton({ name: 'd', dir: true }, true, open), null);
  assert.equal(ctx.quickLookButton({ name: 'a.txt' }, false, open), null);
  const b = ctx.quickLookButton({ name: 'a.txt', dir: false }, true, open);
  assert.deepEqual([b.tag, b.type, b.dataset.a, b.getAttribute('aria-label')], ['button', 'button', 'ql', 'Quick look']);
  assert.equal(opened, 0);
  b.onclick();
  assert.equal(opened, 1);
});

test('text shows with numbers, and Copy gives it without a byte order mark', async () => {
  const p = panel();
  const text = '\ufeff' + Array.from({ length: 1200 }, (_, i) => 'row ' + i).join('\r\n') + '\r\n';
  const done = p.ql.open('/a.log', 'a.log', 5);
  assert.equal(p.els.panel.hidden, false);
  assert.equal(p.doc.activeElement, p.els.panel);
  assert.deepEqual([p.els.name.textContent, p.says().meta, p.els.copy.disabled], ['a.log', 'Loading...', true]);
  assert.equal(p.ql.path, '/a.log');
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].url, 'view:/a.log');
  assert.equal(p.calls[0].opts.cache, 'no-store');
  assert.equal(p.calls[0].opts.signal.aborted, false);
  p.reply(0, textReply(text, { size: 4321 }));
  await done;
  assert.deepEqual(p.says(), { meta: 'text · 4321 B · 1200 lines · shown in full', note: '' });
  assert.equal(p.els.box.style.props['--digits'], '4');
  assert.deepEqual(p.els.box.kids.map((k) => k.style.props['--n']), ['500', '500', '200']);
  const numbers = p.els.box.kids.flatMap((k) => k.kids[0].textContent.split('\n'));
  assert.deepEqual([numbers.length, numbers[0], numbers[500], numbers.at(-1)], [1200, '1', '501', '1200']);
  assert.equal(p.els.copy.disabled, false);
  await p.els.copy.onclick();
  assert.deepEqual(p.doc.copied, [text.slice(1)]);
  assert.equal(p.els.said.textContent, 'Copied');
  assert.deepEqual([...p.timers.values()].map((t) => t.ms), [2000]);
  [...p.timers.values()][0].fn();
  assert.equal(p.els.said.textContent, '');
});

test('line counts, truncation and invalid UTF-8 are said', async () => {
  const p = panel();
  const cut = 'Only the first 1 MB is shown. Download gets the full file.';
  const bad = 'Some characters are not valid UTF-8 and show as \ufffd.';
  await p.show('one', textReply('a\n'));
  assert.equal(p.says().meta, 'text · 2 B · 1 line · shown in full');
  await p.show('none', textReply(''));
  assert.equal(p.says().meta, 'text · 0 B · 0 lines · shown in full');
  assert.equal(p.els.box.kids.length, 0);
  await p.show('big', textReply('a\nb', { size: 2000000, truncated: true }));
  assert.deepEqual(p.says(), { meta: 'text · 2000000 B · 2 lines · first 1 MB shown', note: cut });
  await p.show('latin', textReply('w\ufffdrld', { size: 5, invalid: true }));
  assert.deepEqual(p.says(), { meta: 'text · 5 B · 1 line · shown in full', note: bad });
  await p.show('both', textReply('x', { truncated: true, invalid: true }));
  assert.equal(p.says().note, cut + ' ' + bad);
});

// Notes what was in the box each time an offset was reset: an empty box forgets it.
const watchScroll = (box) => {
  const resets = [];
  for (const k of ['scrollTop', 'scrollLeft']) {
    Object.defineProperty(box, k, { set: (v) => resets.push([k, v, box.kids.map((x) => x.tag).join()]) });
  }
  return resets;
};
const rewound = (tag) => [['scrollTop', 0, tag], ['scrollLeft', 0, tag]];

test('new content starts at its top left', async () => {
  const p = panel();
  const resets = watchScroll(p.els.box);
  await p.show('a.txt', textReply('a'));
  assert.deepEqual(resets.splice(0), rewound('div'));
  await p.show('a.png', imageReply());
  assert.deepEqual(resets.splice(0), rewound('img'));
  p.els.box.kids[0].onload();
  assert.deepEqual(resets.splice(0), rewound('img'));
});

test('the panel is scrolled into view once it has something to show', async () => {
  const p = panel();
  const times = () => (p.els.panel.scrolled || []).splice(0);
  const done = p.ql.open('/a', 'a', 1);
  assert.deepEqual(times(), []);                       // still loading
  p.reply(0, textReply('a'));
  await done;
  assert.deepEqual(times(), ['nearest']);
  for (const res of [jsonReply(404, {}), jsonReply(415, {}), jsonReply(500, {})]) {
    await p.show('b', res);
    assert.deepEqual(times(), ['nearest'], String(res.status));
  }
  await p.show('c.png', imageReply());
  assert.deepEqual(times(), []);                       // no size until it loads
  const [img] = p.els.box.kids;
  img.onload();
  assert.deepEqual(times(), ['nearest']);
  img.onerror();
  assert.deepEqual(times(), ['nearest']);

  const late = p.ql.open('/d', 'd', 1);
  await p.show('e', textReply('e'));
  times();
  p.reply(p.calls.length - 2, textReply('d'));
  await late;
  img.onload();
  p.ql.close();
  assert.deepEqual(times(), []);
});

test('markup in a file or its name stays text', async () => {
  const p = panel();
  const text = '<script>alert(1)</script>\n<svg onload="alert(2)"><img src=x onerror=alert(3)>';
  const name = '<svg onload=alert(4)><script>.txt';
  await p.show(name, textReply(text));
  assert.equal(p.els.name.textContent, name);
  assert.equal(p.els.box.kids[0].kids[1].textContent, text + '\n');
  assert.deepEqual([...new Set(p.doc.made)].sort(), ['div', 'pre']);
  await p.show(name, jsonReply(500, { error: '<script>boom</script>' }));
  assert.equal(p.says().note, 'Could not open this file: <script>boom</script>');
  assert.deepEqual([...new Set(p.doc.made)].sort(), ['div', 'pre']);
});

test('failures say what happened and leave Copy off', async () => {
  const p = panel();
  const cases = [
    ['no preview', jsonReply(415, { error: NO_PREVIEW }), 'file · 9 B', NO_PREVIEW],
    ['another type', new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }), 'file · 9 B', NO_PREVIEW],
    ['svg as an image', imageReply('image/svg+xml'), 'file · 7 B', NO_PREVIEW],
    ['gone', jsonReply(404, { error: 'not found' }), '', GONE],
    ['server error', jsonReply(500, { error: 'could not read the file' }), '', 'Could not open this file: could not read the file'],
    ['proxy page', new Response('<h1>Bad gateway</h1>', { status: 502 }), '', 'Could not open this file: HTTP 502'],
    ['null body', jsonReply(500, null), '', 'Could not open this file: HTTP 500'],
  ];
  for (const [what, res, meta, note] of cases) {
    await p.show('ok.txt', textReply('earlier'));
    await p.show(what, res);
    assert.deepEqual(p.says(), { meta, note }, what);
    assert.equal(p.els.copy.disabled, true, what);
    assert.equal(p.els.box.kids.length, 0, what);
  }
  const done = p.ql.open('/x', 'x', 1);
  p.calls.at(-1).fail(new TypeError('Failed to fetch'));
  await done;
  assert.deepEqual(p.says(), { meta: '', note: 'Could not open this file: Failed to fetch' });
  assert.equal(p.els.copy.disabled, true);
  await p.els.copy.onclick();
  assert.deepEqual(p.doc.copied, []);
  assert.equal(p.made.length, 0);
});

test('a file with no preview is named by its extension', async () => {
  const p = panel();
  for (const [name, type] of [
    ['a.zip', 'zip'], ['Backup.tar.GZ', 'gz'], ['README', 'file'], ['.env', 'file'], ['odd.', 'file'],
  ]) {
    await p.show(name, jsonReply(415, { error: NO_PREVIEW }), 204);
    assert.deepEqual(p.says(), { meta: type + ' · 204 B', note: NO_PREVIEW }, name);
  }
});

test('an image is fetched once and its URL is revoked once', async () => {
  const p = panel();
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    await p.show('cat of ' + type, imageReply(type));
    const [img] = p.els.box.kids;
    assert.deepEqual([img.tag, img.alt, img.src], ['img', 'cat of ' + type, p.made.at(-1)], type);
    assert.equal(p.says().meta, 'Loading...');
    img.onload();
    assert.deepEqual(p.says(), { meta: 'image · 7 B · shown in full', note: '' });
    assert.equal(p.els.copy.disabled, true);
  }
  assert.equal(p.calls.length, 4);
  assert.deepEqual(p.revoked, p.made.slice(0, 3));     // replaced
  p.ql.close();
  assert.deepEqual(p.revoked, p.made);                 // closed
  assert.equal(p.els.box.kids.length, 0);

  await p.show('broken.png', imageReply());
  const [img] = p.els.box.kids;
  img.onerror();
  assert.deepEqual(p.says(), { meta: 'png · 7 B', note: NO_PREVIEW });
  assert.equal(p.els.box.kids.length, 0);
  assert.deepEqual(p.revoked, p.made);
  p.ql.close();
  assert.deepEqual(p.revoked, p.made);
});

test('late image events from an earlier open change nothing', async () => {
  const p = panel();
  await p.show('a.png', imageReply());
  const [img] = p.els.box.kids;
  await p.show('b.txt', textReply('bee'));
  const before = p.says();
  img.onload();
  img.onerror();
  assert.deepEqual(p.says(), before);
  assert.equal(p.els.box.textContent, '1bee\n');
  assert.deepEqual(p.revoked, p.made);
});

test('closing while loading', async () => {
  const p = panel();
  const done = p.ql.open('/a', 'a', 1);
  p.els.close.onclick({ type: 'click' });
  assert.equal(p.calls[0].opts.signal.aborted, true);
  assert.deepEqual([p.els.panel.hidden, p.ql.path], [true, null]);
  assert.deepEqual(p.changes, ['/a', null]);
  assert.deepEqual(p.focused, ['/a']);
  p.calls[0].fail(new DOMException('aborted', 'AbortError'));
  await done;
  assert.equal(p.says().note, '');
  p.ql.close();                                        // already closed
  assert.deepEqual([p.changes.length, p.focused.length], [2, 1]);
  await p.show('b', textReply('b'));
  p.ql.close(false);
  assert.deepEqual(p.changes, ['/a', null, '/b', null]);
  assert.deepEqual(p.focused, ['/a']);
  assert.deepEqual([p.els.box.kids.length, p.els.copy.disabled], [0, true]);
});

test('a late reply or a late body from an earlier open changes nothing', async () => {
  for (const late of [textReply('AAA'), imageReply(), jsonReply(500, { error: 'late' })]) {
    const p = panel();
    const a = p.ql.open('/a', 'a', 1);
    await p.show('b', textReply('BBB'));
    assert.equal(p.calls[0].opts.signal.aborted, true);
    const before = p.says();
    p.reply(0, late);
    await a;
    assert.deepEqual(p.says(), before);
    assert.equal(p.els.box.textContent, '1BBB\n');
    assert.deepEqual([p.ql.path, p.made.length], ['/b', 0]);
    assert.deepEqual(p.changes, ['/a', '/b']);
    assert.deepEqual(p.focused, []);
  }
  // The headers arrived in time, the body did not.
  for (const [method, res, value] of [
    ['text', textReply('AAA'), 'AAA'],
    ['blob', imageReply(), new Blob(['x'])],
    ['json', jsonReply(500, {}), { error: 'late' }],
  ]) {
    const p = panel();
    let release;
    res[method] = () => new Promise((r) => { release = r; });
    const a = p.ql.open('/a', 'a', 1);
    p.reply(0, res);
    await settle();
    await p.show('b', textReply('BBB'));
    const before = p.says();
    release(value);
    await a;
    assert.deepEqual(p.says(), before, method);
    assert.equal(p.els.box.textContent, '1BBB\n', method);
    assert.equal(p.made.length, 0, method);
  }
});

test('copy: clipboard when secure, a textarea when not, and saying so when blocked', async () => {
  for (const secure of [true, false]) {
    const b = browser({ secure });
    const button = new El('button', b.doc);
    button.focus();
    await b.ctx.copyToClipboard('some text');
    assert.deepEqual(b.doc.copied, ['some text']);
    assert.equal(b.doc.made.includes('textarea'), !secure);
    assert.equal(b.doc.body.kids.length, 0);
    assert.equal(b.doc.activeElement, button);

    const p = panel({ secure, copyOk: false });
    await p.show('a', textReply('a'));
    p.els.copy.focus();
    await p.els.copy.onclick();
    assert.equal(p.els.said.textContent, NO_COPY);
    assert.equal(p.doc.body.kids.length, 0);
    assert.equal(p.doc.activeElement, p.els.copy);
    await p.show('b', textReply('b'));
    assert.equal(p.els.said.textContent, '');
  }
});

test('the script never builds markup', () => {
  const src = fs.readFileSync(CLIENT, 'utf8');
  for (const word of ['innerHTML', 'insertAdjacentHTML', 'document.write', 'iframe', '<object', '<embed']) {
    assert.equal(src.includes(word), false, word);
  }
});

// --- the page --------------------------------------------------------------
const PAGE = fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'index.html'), 'utf8');
// A top-level function of the page, on one line or up to its closing brace.
const fnSource = (name) => {
  const head = `^(?:async )?function ${name}\\(`;
  return (PAGE.match(new RegExp(head + '.*\\}$', 'm')) || PAGE.match(new RegExp(head + '[\\s\\S]*?^\\}$', 'm')))?.[0] ?? '';
};

test('page: the panel sits right before the table, with its three buttons', () => {
  assert.match(PAGE, /<section class="qlook" id="qlook" tabindex="-1" aria-labelledby="ql-title" hidden>(?:(?!<\/section>)[\s\S])*<\/section>\s*<div class="tablewrap">/);
  for (const [id, label] of [['ql-dl', 'Download'], ['ql-copy', 'Copy text'], ['ql-close', 'Close']]) {
    assert.match(PAGE, new RegExp(`<button type="button" class="act[^"]*" id="${id}"[^>]*>${label}</button>`), id);
  }
  assert.match(PAGE, /<script src="quick-look\.js"><\/script>/);
});

test('page: file rows get the eye button beside the four actions', () => {
  const render = fnSource('render');
  assert.match(render, /quickLookButton\(it, quickLookOn, /);
  // Once, and after the parent row is done with.
  assert.equal(render.split('quickLookButton(').length, 2);
  assert.ok(render.indexOf('quickLookButton(') > render.indexOf('for (const it of sorted(list))'));
  for (const a of ['dl', 'wg', 'rn', 'del']) assert.ok(render.includes(`<button data-a="${a}"`), a);
  assert.match(PAGE, /^let quickLookOn = false;/m);
});

test('page: the footnote about text is hidden under an image', () => {
  assert.match(PAGE, /^\.qlook:has\(#ql-box img\) \.ql-foot small\{display:none\}$/m);
});

// With 100% as the minimum, a maximum smaller than it is ignored, and Chrome
// leaves the column at the box width: long lines are clipped, with no scrolling
// to them. max-content as the minimum keeps them; 1fr fills the box for short files.
test('page: the column of lines is as wide as its longest, and no narrower than the box', () => {
  assert.match(PAGE, /^#ql-box\{[^}]*grid-template-columns:minmax\(max-content,1fr\)\}/m);
});

test('page: the activity log names previews', () => {
  assert.match(PAGE, /const ACTION_LABEL = \{[^}]*\bview:'view'/);
  const source = PAGE.match(/^const logDetail = [\s\S]*?;$/m)[0];
  const logDetail = vm.runInNewContext(source + '\nlogDetail');
  assert.equal(logDetail({ action: 'view', result: 'no_preview' }), 'no preview');
  assert.equal(logDetail({ action: 'view', result: 'completed', truncated: true }), 'completed: first 1 MB');
  assert.equal(logDetail({ action: 'view', result: 'completed' }), 'completed');
});

// A top-level statement of the page, from its first line to the line closing it.
const statements = (head) => PAGE.match(new RegExp('^' + head + '[\\s\\S]*?^\\}\\)?.*;$', 'gm')) ?? [];
const line = (head) => PAGE.match(new RegExp('^' + head + '.*$', 'm'))?.[0] ?? '';

// The page's quick look block, with a stand-in for the panel itself.
function wiring({ href = 'http://host/', path = '/a.txt', shown = [] } = {}) {
  const got = { closed: [], focused: [] };
  const els = {};
  const $ = (id) => els[id] ??= { id, value: '', focus: () => got.focused.push(id) };
  const ctx = {
    $, shown, location: { href }, URL, fmtSize: (n) => n, markOpen: () => {},
    document: { addEventListener: (type, fn) => got[type] = [...(got[type] || []), fn], querySelector: () => got.dialog ?? null },
    makeQuickLook: (opts) => { got.opts = opts; return { path, close: (...a) => got.closed.push(a) }; },
    panel: null, closePanel: () => got.folderClosed = (got.folderClosed || 0) + 1,
  };
  const keys = statements("document\\.addEventListener\\('keydown'").filter((s) => s.includes("'Escape'"));
  vm.runInNewContext([line('const api = '), line('const pathUrl = '), line('const fileUrl = '),
    ...statements('const ql = makeQuickLook\\('), line("\\$\\('ql-dl'\\)\\.onclick"), ...keys].join('\n'), ctx);
  // One key press, seen by the listeners in the order the page adds them.
  const press = (key = 'Escape', target = {}) => {
    const e = { key, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of got.keydown) fn(e);
    return e;
  };
  return { ctx, got, $, press };
}

test('page: Escape closes quick look, but not over a dialog or another key', () => {
  const w = wiring();
  assert.equal(w.press('Enter').defaultPrevented, false);
  w.got.dialog = {};
  w.press();
  assert.equal(w.got.closed.length, 0);
  w.got.dialog = null;
  assert.equal(w.press().defaultPrevented, true);
  assert.equal(w.got.closed.length, 1);
  const shut = wiring({ path: null });
  assert.equal(shut.press().defaultPrevented, false);
  assert.equal(shut.got.closed.length, 0);
});

test('page: Escape in a filled filter box is left to the browser', () => {
  const w = wiring();
  const search = w.$('search');
  search.value = 'log';
  assert.equal(w.press('Escape', search).defaultPrevented, false);
  assert.equal(w.got.closed.length, 0);
  search.value = '';
  w.press('Escape', search);
  assert.equal(w.got.closed.length, 1);
});

test('page: one Escape closes one panel', () => {
  const w = wiring();
  w.ctx.panel = {};
  w.press();
  assert.deepEqual([w.got.closed.length, w.got.folderClosed], [1, undefined]);
  const shut = wiring({ path: null });
  shut.ctx.panel = {};
  shut.press();
  assert.equal(shut.got.folderClosed, 1);
});

test('page: focus returns to the row, or to the filter when the row is filtered out', () => {
  let eyes = 0;
  const w = wiring({ shown: [{ full: '/a.txt', tr: { querySelector: () => ({ focus: () => eyes++ }) } }] });
  w.got.opts.focusRow('/a.txt');
  assert.deepEqual([eyes, w.got.focused], [1, []]);
  w.got.opts.focusRow('/gone.txt');
  assert.deepEqual([eyes, w.got.focused], [1, ['search']]);
});

test('page: the config reply turns the buttons on and redraws a listed folder', async () => {
  const [source] = statements("fetch\\(api\\('api/config'\\)\\)");
  const run = async (config, shown) => {
    let renders = 0;
    const ctx = {
      shown, quickLookOn: false, folderCfg: null, document: {}, api: (p) => p, $: () => ({}), render: () => renders++,
      fetch: async () => ({ json: async () => config }),
    };
    vm.runInNewContext(source, ctx);
    await settle();
    return [ctx.quickLookOn, renders];
  };
  assert.deepEqual(await run({ quickLook: true }, [{}]), [true, 1]);
  assert.deepEqual(await run({ quickLook: true }, []), [true, 0]);    // the listing draws them
  assert.deepEqual(await run({ quickLook: false }, []), [false, 0]);
  assert.deepEqual(await run({}, []), [false, 0]);
});

test('page: a preview is asked for under the page\'s own path, encoded', () => {
  const full = '/a b/#1/why?/100%/\u03b1.txt';
  const want = 'view/a%20b/%231/why%3F/100%25/%CE%B1.txt';
  for (const href of ['http://host/drop', 'http://host/drop/']) {
    assert.equal(wiring({ href }).got.opts.url(full), 'http://host/drop/api/' + want);
  }
});

test('page: Download fetches the open file', () => {
  const w = wiring({ href: 'http://host/drop/', path: '/a b.txt' });
  w.$('ql-dl').onclick();
  assert.equal(w.ctx.location.href, 'http://host/drop/api/download/a%20b.txt');
});

test('page: changing folder closes quick look', async () => {
  const closed = [];
  const ctx = { ql: { close: (...a) => closed.push(a) }, cwd: '/', selected: new Set(), $: () => ({}), refresh: async () => {} };
  await vm.runInNewContext(fnSource('go') + "\ngo('/sub')", ctx);
  assert.deepEqual(closed, [[false]]);
});

test('page: renaming or deleting the open file closes quick look, once it has worked', async () => {
  for (const [name, call] of [['rename', "rename('/a.txt', 'a.txt')"], ['remove', "remove('/a.txt', 'a.txt', false)"]]) {
    for (const [open, works, want] of [['/a.txt', true, [[false]]], ['/a.txt', false, []], ['/b.txt', true, []]]) {
      const closed = [];
      const ctx = {
        ql: { path: open, close: (...a) => closed.push(a) },
        ask: async () => 'new.txt', post: async () => { if (!works) throw new Error('no'); },
        say: () => {}, refresh: () => {}, txt: (t) => t, strong: (t) => t, nameRules: null,
      };
      await vm.runInNewContext(fnSource(name) + '\n' + call, ctx);
      assert.deepEqual(closed, want, `${name}, ${open} open, ${works ? 'worked' : 'failed'}`);
    }
  }
});

test('page: a redrawn listing marks the open row again', () => {
  let marked = 0;
  const node = () => ({ querySelector: () => ({}) });
  vm.runInNewContext(fnSource('render') + '\nrender()', {
    drawSortHeads: () => {}, drawSelection: () => {}, markOpen: () => marked++, sorted: (l) => l,
    rows: { append: () => {} }, document: { createElement: node }, $: () => ({ value: '' }),
    cwd: '/sub', items: [], shown: [], selected: new Set(), ICON: {},
  });
  assert.equal(marked, 1);
});
