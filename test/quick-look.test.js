// Quick look tests. The server runs as a child process against a temp folder.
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
