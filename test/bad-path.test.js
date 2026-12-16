// A request path that cannot be decoded gets 400 {"error":"bad path"} and the
// server keeps running. Server runs as a child process; raw sockets are used
// so the exact bytes reach it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER = path.join(import.meta.dirname, '..', 'server.js');
const procs = [], dirs = [];

const freePort = () => new Promise((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-'));
  dirs.push(dir);
  const port = await freePort();
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, REPO_ROOT: path.join(dir, 'files'), SETTINGS_FILE: path.join(dir, 'state', 'settings.json'),
           PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.push(proc);
  const s = { port, proc, dir, exited: false, err: '' };
  proc.on('exit', () => { s.exited = true; });
  proc.stderr.on('data', (d) => { s.err += d; });
  await new Promise((res, rej) => {
    proc.stdout.on('data', (d) => { if (String(d).includes('serving')) res(); });
    proc.on('exit', () => rej(new Error('server exited: ' + s.err)));
  });
  return s;
}

after(() => {
  for (const p of procs) p.kill();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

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

const status = (reply) => Number((/^HTTP\/1\.1 (\d+)/.exec(reply) || [])[1]);
const bodyOf = (reply) => reply.slice(reply.indexOf('\r\n\r\n') + 4);

async function stillUp(s) {
  assert.equal(s.exited, false, 'the server process exited: ' + s.err);
  const r = await fetch(`http://127.0.0.1:${s.port}/api/config`);
  assert.equal(r.status, 200);
}

const cases = [
  ['GET download', 'GET /api/download/a%zz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'],
  ['GET static', 'GET /a%zz.html HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'],
  ['GET api', 'GET /api/config%zz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'],
  ['HEAD', 'HEAD /api/upload/a%zz?id=aa&size=1&lastModified=1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'],
  ['POST delete', 'POST /api/delete%zz HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"target":"/a"}'],
  ['PUT upload with a body', 'PUT /api/upload/a%zz?id=aa&size=5&lastModified=1 HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello'],
  // Plain requests with no folder=: 1.10.0 crashed on these.
  ['plain GET of a file', 'GET /a%zz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'],
  ['plain PUT with no query', 'PUT /api/upload/a%zz HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello'],
  // A folder upload refuses the bad escape itself, still with 400.
  ['PUT folder upload', 'PUT /api/upload/a%zz?id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&size=5&lastModified=1&folder=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello'],
];

for (const [name, req] of cases) {
  test('bad escape: ' + name + ' gets 400 and the server stays up', async () => {
    const s = await start();
    const reply = await raw(s.port, req);
    assert.equal(status(reply), 400, reply);
    if (!req.startsWith('HEAD')) assert.deepEqual(JSON.parse(bodyOf(reply)), { error: 'bad path' });
    await stillUp(s);
  });
}

// Targets the URL parser itself rejects, however the path is spelled.
for (const target of ['//', '//[', 'http://[x', 'http://[x/api/config', 'http://']) {
  test('unparseable target ' + JSON.stringify(target) + ' gets 400 and the server stays up', async () => {
    const s = await start();
    const reply = await raw(s.port, `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    assert.equal(status(reply), 400, reply);
    assert.deepEqual(JSON.parse(bodyOf(reply)), { error: 'bad path' });
    await stillUp(s);
  });
}

test('a refused bad path is not written to the activity log', async () => {
  const s = await start();
  await raw(s.port, cases[0][1]);
  await raw(s.port, cases[4][1]);
  await stillUp(s);
  const log = path.join(s.dir, 'state', 'activity.log');
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  assert.equal(text, '');
});
