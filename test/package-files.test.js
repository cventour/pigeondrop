// A module that server.js imports but package.json "files" leaves out would
// work in a checkout and break in the published package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { files } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const covered = (rel) => files.some((f) => {
  const p = f.replace(/^\.\//, '').replace(/\/$/, '');
  return rel === p || rel.startsWith(p + '/');
});

test('every local module the server imports ships in the package', () => {
  const seen = [];
  for (const src of ['server.js', 'resume.js', 'folder.js', 'view.js']) {
    const dir = path.posix.dirname(src);
    const text = fs.readFileSync(path.join(root, src), 'utf8');
    for (const m of text.matchAll(/^\s*import\b[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]/gm)) {
      const rel = path.posix.normalize(path.posix.join(dir, m[1]));
      seen.push(rel);
      assert.ok(covered(rel), `${rel} (imported by ${src}) is not covered by package.json "files"`);
    }
  }
  assert.ok(seen.includes('resume.js'), `imports found: ${seen}`);
});

test('the preview module ships in the package', () => {
  assert.ok(covered('view.js'));
});

test('the folder client script ships in the package', () => {
  assert.ok(covered('public/folder-client.js'));
});
