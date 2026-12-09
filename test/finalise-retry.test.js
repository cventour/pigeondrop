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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;

// The browser asks again after "no answer from the server": an empty-body PUT
// at offset = size. During a slow scan it must re-attach to the running scan
// and return what the original request returns, with one REQMOD in all. This
// guards behaviour the server already has.
test('an empty PUT at offset=size during a slow scan returns the same result, scanned once', async () => {
  const s = await start();
  const ic = await recordingIcap(800);
  await scanner(s, ic.port);
  const buf = crypto.randomBytes(1 * MB);
  const id = crypto.randomBytes(16).toString('hex'), lm = 31;
  const q = `?id=${id}&size=${buf.length}&lastModified=${lm}`;
  const original = s.call('/api/upload/late.bin' + q, { method: 'PUT', body: buf }).then(async (r) => ({ status: r.status, json: await r.json() }));
  for (let i = 0; i < 100 && ic.seen.reqmods === 0; i++) await sleep(20);
  assert.equal(ic.seen.reqmods, 1, 'the scan is running');
  const again = await s.call('/api/upload/late.bin' + q + `&offset=${buf.length}`, { method: 'PUT', body: Buffer.alloc(0) });
  const second = { status: again.status, json: await again.json() };
  const first = await original;
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, first.json);
  assert.equal(second.json.scan, 'clean');
  assert.equal(ic.seen.reqmods, 1, 'the scanner saw exactly one REQMOD');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(s.root, 'late.bin'))).digest('hex'),
    crypto.createHash('sha256').update(buf).digest('hex'));
});
