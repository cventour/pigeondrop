// --help and -h print the usage and exit before the server touches disk or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER = path.join(import.meta.dirname, '..', 'server.js');

const freePort = () => new Promise((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

const refused = (port) => new Promise((res) => {
  const c = net.connect(port, '127.0.0.1');
  c.on('connect', () => { c.destroy(); res('connected'); });
  c.on('error', (e) => res(e.code));
});

for (const flag of ['--help', '-h']) {
  test(`${flag} prints usage and exits without starting`, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-help-'));
    try {
      const root = path.join(tmp, 'files');
      const settings = path.join(tmp, 'settings.json');
      const port = await freePort();
      const r = spawnSync(process.execPath, [SERVER, flag], {
        env: { ...process.env, REPO_ROOT: root, SETTINGS_FILE: settings, PORT: String(port) },
        encoding: 'utf8', timeout: 10000,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /REPO_ROOT/);
      assert.match(r.stdout, /FOLDER_UPLOAD_MAX_FILES/);
      assert.match(r.stdout, /QUICK_LOOK/);
      assert.match(r.stdout, /https:\/\/github\.com\/cventour\/pigeondrop#readme/);
      assert.equal(fs.existsSync(root), false, 'REPO_ROOT must not be created');
      assert.equal(fs.existsSync(settings), false, 'SETTINGS_FILE must not be created');
      assert.equal(await refused(port), 'ECONNREFUSED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}
