// Idle timeout for non-upload request bodies (delete, rename, mkdir, zip, settings).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER = path.join(import.meta.dirname, '..', 'server.js');
const UA = 'pigeon-test/1.0';
const procs = [], dirs = [];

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
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  await new Promise((res, rej) => {
    proc.stdout.on('data', (d) => { if (String(d).includes('serving')) res(); });
    proc.on('exit', () => rej(new Error('server exited: ' + err)));
  });
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  const base = `http://127.0.0.1:${port}`;
  const call = (p, o = {}) => fetch(base + p, { ...o, headers: { 'user-agent': UA, ...o.headers } });
  const post = (p, obj, method = 'POST') => call(p, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) });
  return { dir, root: path.join(dir, 'files'), port, call, post };
}

after(() => {
  for (const p of procs) p.kill();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

// Raw socket that sends a head with Content-Length 100 plus 1 byte, then stops.
function stalled(port, route = '/api/delete') {
  const sock = net.connect(port, '127.0.0.1');
  const t0 = Date.now();
  sock.on('error', () => {});
  sock.write(`POST ${route} HTTP/1.1\r\nHost: x\r\nUser-Agent: ${UA}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
  const closed = new Promise((res) => sock.on('close', () => res(Date.now() - t0)));
  return { sock, closed };
}
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r('open'), ms))]);

test('a body that goes silent is closed after the idle limit', async () => {
  const s = await start({ BODY_IDLE_MS: '500' });
  const { sock, closed } = stalled(s.port);
  const ms = await within(closed, 4000);
  sock.destroy();
  assert.notEqual(ms, 'open', 'connection stayed open');
  assert.ok(ms >= 400 && ms < 3000, 'closed after ' + ms);
});

test('a slow but moving body is not cut', async () => {
  const s = await start({ BODY_IDLE_MS: '500' });
  const body = JSON.stringify({ target: '/nothing' });
  const sock = net.connect(s.port, '127.0.0.1');
  sock.on('error', () => {});
  let got = '';
  sock.on('data', (d) => { got += d; });
  sock.write(`POST /api/delete HTTP/1.1\r\nHost: x\r\nUser-Agent: ${UA}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`);
  for (const ch of body) { sock.write(ch); await new Promise((r) => setTimeout(r, 200)); }
  const deadline = Date.now() + 3000;
  while (!/^HTTP\/1\.1 \d{3}/.test(got) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  sock.destroy();
  assert.match(got, /^HTTP\/1\.1 \d{3}/, 'got an answer');
});

test('delete, rename, mkdir, zip and settings save still work', async () => {
  const s = await start({ BODY_IDLE_MS: '500' });
  fs.writeFileSync(path.join(s.root, 'a.txt'), 'hi');
  fs.writeFileSync(path.join(s.root, 'b.txt'), 'yo');
  let r = await s.post('/api/mkdir', { dir: '/', name: 'sub' });
  assert.equal(r.status, 200); assert.ok(fs.existsSync(path.join(s.root, 'sub')));
  r = await s.post('/api/rename', { target: '/a.txt', name: 'c.txt' });
  assert.equal(r.status, 200); assert.ok(fs.existsSync(path.join(s.root, 'c.txt')));
  r = await s.post('/api/delete', { target: '/b.txt' });
  assert.equal(r.status, 200); assert.ok(!fs.existsSync(path.join(s.root, 'b.txt')));
  r = await s.call('/api/zip', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ path: '/c.txt' }).toString() });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /zip/);
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  const cur = await (await s.call('/api/settings')).json();
  r = await s.post('/api/settings', cur, 'PUT');
  assert.equal(r.status, 200);
});

test('after a normal request the keep-alive timer still closes an idle socket', async () => {
  const s = await start({ BODY_IDLE_MS: '30000', KEEP_ALIVE_MS: '700' });
  const body = JSON.stringify({ target: '/nothing' });
  const sock = net.connect(s.port, '127.0.0.1');
  sock.on('error', () => {});
  let got = '';
  sock.on('data', (d) => { got += d; });
  const closed = new Promise((res) => sock.on('close', () => res(Date.now())));
  sock.write(`POST /api/delete HTTP/1.1\r\nHost: x\r\nUser-Agent: ${UA}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  await new Promise((r) => setTimeout(r, 200));
  assert.match(got, /^HTTP\/1\.1 \d{3}/);
  const t0 = Date.now();
  const at = await within(closed, 5000);
  assert.notEqual(at, 'open', 'idle socket left open');
  assert.ok(at - t0 < 3000);
});

test('a slow answer after the body has been read is not cut', async () => {
  const s = await start({ BODY_IDLE_MS: '500' });
  // Fake ICAP server that takes 1500 ms (three idle limits) to answer OPTIONS.
  const icap = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = '';
    sock.on('data', (c) => {
      buf += c.toString('latin1');
      if (buf.includes('\r\n\r\n')) setTimeout(() => sock.end('ICAP/1.0 500 Server Error\r\n\r\n'), 1500);
    });
  });
  await new Promise((res) => icap.listen(0, '127.0.0.1', res));
  try {
    const t0 = Date.now();
    const r = await s.post('/api/settings/icap-test', { host: '127.0.0.1', port: icap.address().port });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.ok(Date.now() - t0 >= 1400, 'the answer really was slow');
  } finally { icap.close(); }
});
