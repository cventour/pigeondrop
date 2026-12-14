// Pure helpers for folder uploads: path parsing, the depth check, env caps and
// the per-folder file tally.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFolderPath, checkSegments, folderCaps, createFolderRuns } from '../folder.js';
import { parseUploadQuery } from '../resume.js';

const ID = '0123456789abcdef0123456789abcdef';
const ID2 = 'fedcba9876543210fedcba9876543210';
const HEX = 'abcdef0123456789abcdef0123456789';
const q = (s) => parseUploadQuery(new URLSearchParams(s));
const bad = (raw, error = 'bad path') => assert.deepEqual(parseFolderPath(raw), { ok: false, error }, raw);

test('parseFolderPath splits and decodes each segment alone', () => {
  assert.deepEqual(parseFolderPath('/a/b/c.txt'), { ok: true, segments: ['a', 'b', 'c.txt'] });
  assert.deepEqual(parseFolderPath('/c.txt'), { ok: true, segments: ['c.txt'] });
  assert.deepEqual(parseFolderPath('/my%20dir/caf%C3%A9.txt'), { ok: true, segments: ['my dir', 'café.txt'] });
});

test('parseFolderPath refuses traversal, empties and separators', () => {
  for (const raw of ['', '/', '/a//b', '/a/b/', '/../x', '/a/..', '/./x', '/a/.', '/%2e%2e/x', '/%2E%2e/x', '/%2e./x',
    '/a/%2e', '/a%2Fb/c', '/a%2fb/c', '/a%5Cb/c', '/a%5cb/c', '/a\\b/c', '/a/b\\c',
    '/%252e%252e/x', '/a/%252f/x', '/a%255cb/x', '/a/b%2541', '/%E0%A4%A/x', '/a/%E0%A4%A', '/a%00b/c'])
    bad(raw);
});

test('parseFolderPath accepts names that merely contain two dots', () => {
  assert.deepEqual(parseFolderPath('/a..b/notes..txt'), { ok: true, segments: ['a..b', 'notes..txt'] });
  assert.deepEqual(parseFolderPath('/v1..2/f'), { ok: true, segments: ['v1..2', 'f'] });
  assert.deepEqual(checkSegments(['a..b', 'notes..txt'], { maxDepth: 16 }), { ok: true });
});

test('parseFolderPath refuses padded, partial-shaped and over-long folder segments', () => {
  bad('/%20a/x');
  bad('/a%20/x');
  bad('/x.part/f');
  bad('/x.part.json/f');
  bad(`/x.${HEX}.part/f`);
  bad(`/${'a'.repeat(201)}/f`);
  assert.equal(parseFolderPath(`/${'a'.repeat(200)}/f`).ok, true);
});

test('parseFolderPath limits a folder segment by bytes as well as characters', () => {
  bad(`/${'\u4e2d'.repeat(100)}/f`);          // 100 chars, 300 bytes
  assert.equal(parseFolderPath(`/${'\u4e2d'.repeat(85)}/f`).ok, true);   // 255 bytes
  bad(`/${'\u4e2d'.repeat(85)}a/f`);          // 256 bytes
});

test('an over-long file name is judged on its shape first', () => {
  const long = 'n'.repeat(250);
  bad(`/a/${long}.part`, 'bad filename');
  bad(`/a/${long}.${HEX}`, 'bad filename');
  bad(`/a/${long}%2541`, 'bad path');
  bad(`/a/${long}`, 'file name too long');
});

test('parseFolderPath refuses bad file names with their own errors', () => {
  bad('/a/x.part', 'bad filename');
  bad('/a/x.part.json', 'bad filename');
  bad('/a/x.part.json.tmp', 'bad filename');
  bad(`/a/x.${HEX}.part`, 'bad filename');
  bad(`/a/x.${HEX}`, 'bad filename');
  bad(`/a/x.${HEX.toUpperCase()}`, 'bad filename');
  bad(`/a/${'n'.repeat(250)}`, 'file name too long');
  assert.equal(parseFolderPath('/a/x.part2').ok, true);
});

test('checkSegments enforces depth on decoded segments', () => {
  const deep = (n) => [...Array(n).fill('d'), 'f.txt'];
  assert.deepEqual(checkSegments(deep(16), { maxDepth: 16 }), { ok: true });
  assert.deepEqual(checkSegments(deep(17), { maxDepth: 16 }), { ok: false, error: 'folder too deep' });
  assert.deepEqual(checkSegments(['f.txt'], { maxDepth: 0 }), { ok: true });
  // parseFolderPath leaves the depth to its caller.
  assert.equal(parseFolderPath('/' + deep(17).join('/')).ok, true);
});

test('checkSegments applies the per-segment rules too', () => {
  const c = (s) => checkSegments(s, { maxDepth: 16 });
  assert.deepEqual(c([]), { ok: false, error: 'bad path' });
  assert.deepEqual(c(['a', '..', 'f']), { ok: false, error: 'bad path' });
  assert.deepEqual(c(['a/b', 'f']), { ok: false, error: 'bad path' });
  assert.deepEqual(c([' a', 'f']), { ok: false, error: 'bad path' });
  assert.deepEqual(c([5, 'f']), { ok: false, error: 'bad path' });
  assert.deepEqual(c(['a', 'f.part']), { ok: false, error: 'bad filename' });
  assert.deepEqual(c(['a', 'n'.repeat(250)]), { ok: false, error: 'file name too long' });
});

test('parseUploadQuery reads folder only when present', () => {
  assert.deepEqual(q(`id=${ID}&size=1&lastModified=2&folder=${ID2}`),
    { ok: true, id: ID, offset: null, size: 1, lastModified: 2, mode: null, folder: ID2 });
  assert.deepEqual(q(`id=${ID}&size=1&lastModified=2`),
    { ok: true, id: ID, offset: null, size: 1, lastModified: 2, mode: null });
  assert.deepEqual(q(''), { ok: true, id: null, offset: null, size: null, lastModified: null, mode: null });
  assert.deepEqual(q('mode=keep'), { ok: true, id: null, offset: null, size: null, lastModified: null, mode: 'keep' });
  assert.deepEqual(q(`id=${ID}&size=0&lastModified=0&offset=3&mode=replace`),
    { ok: true, id: ID, offset: 3, size: 0, lastModified: 0, mode: 'replace' });
  assert.deepEqual(q(`id=${ID}&size=1&lastModified=2&folder=nope`), { ok: false, error: 'bad folder' });
  assert.deepEqual(q(`id=${ID}&size=1&lastModified=2&folder=${ID}&folder=${ID2}`), { ok: false, error: 'repeated folder' });
  assert.deepEqual(q(`folder=${ID2}`), { ok: false, error: 'id required' });
});

test('folderCaps reads the env and ignores anything but a positive integer', () => {
  assert.deepEqual(folderCaps({}), { maxDepth: 16, maxFiles: 5000 });
  assert.deepEqual(folderCaps({ FOLDER_UPLOAD_MAX_DEPTH: '4', FOLDER_UPLOAD_MAX_FILES: '10' }), { maxDepth: 4, maxFiles: 10 });
  for (const v of ['0', '-1', '1.5', 'abc', '', ' 5', '1234567890'])
    assert.deepEqual(folderCaps({ FOLDER_UPLOAD_MAX_DEPTH: v, FOLDER_UPLOAD_MAX_FILES: v }), { maxDepth: 16, maxFiles: 5000 }, v);
});

const run = (opts = {}) => createFolderRuns({ maxFiles: 3, ...opts });
const P = ['/d/a.txt', '/d/b.txt'];

test('declare refuses too many files and a repeated run id', () => {
  const r = run();
  assert.deepEqual(r.declare('r1', ['/1', '/2', '/3', '/4'], 0), { ok: false, error: 'too many files in one folder upload' });
  assert.equal(r.size(), 0);
  assert.deepEqual(r.declare('r1', P, 0), { ok: true });
  assert.deepEqual(r.declare('r1', P, 1), { ok: false, error: 'folder upload already declared' });
});

test('allow judges the run, the path and whether it is done', () => {
  const r = run();
  assert.equal(r.allow('nope', '/d/a.txt', 0), 'unknown folder upload');
  r.declare('r1', P, 0);
  assert.equal(r.allow('r1', '/d/a.txt', 1), null);
  assert.equal(r.allow('r1', '/d/zzz.txt', 1), 'not part of this folder upload');
  r.finish('r1', '/d/a.txt');
  assert.equal(r.allow('r1', '/d/a.txt', 2), 'already uploaded in this folder upload');
  assert.equal(r.allow('r1', '/d/b.txt', 2), null);
});

test('close checks the counts, then ends the run', () => {
  const ok = { files: 2, uploaded: 1, blocked: 1, skipped: 0, failed: 0, bytes: 10, leftOut: 0 };
  for (const patch of [{ files: -1 }, { uploaded: 1.5 }, { bytes: '10' }, { leftOut: undefined }, { failed: 4 },
    { files: 4 }, { uploaded: 2, blocked: 1 }, { skipped: 2, uploaded: 1 }, { bytes: 2 ** 60 }]) {
    const r = run();
    r.declare('r1', P, 0);
    assert.deepEqual(r.close('r1', { ...ok, ...patch }, 3), { ok: false, error: 'bad folder summary' }, JSON.stringify(patch));
  }
  const r = run();
  assert.deepEqual(r.close('r1', ok, 3), { ok: false, error: 'bad folder summary' });
  r.declare('r1', P, 0);
  assert.deepEqual(r.close('r1', ok, 3), { ok: true, declared: 2 });
  assert.equal(r.allow('r1', '/d/b.txt', 1), 'folder upload is over');
  assert.deepEqual(r.close('r1', ok, 3), { ok: false, error: 'bad folder summary' });
});

test('runs keep at most 64 and evict the oldest touched', () => {
  const r = run();
  const id = (n) => `r${n}`;
  for (let i = 0; i < 64; i++) r.declare(id(i), P, i);
  assert.equal(r.size(), 64);
  assert.equal(r.allow(id(0), '/d/a.txt', 100), null);   // run 0 is now the freshest
  r.declare('new', P, 101);
  assert.equal(r.size(), 64);
  assert.equal(r.allow(id(1), '/d/a.txt', 102), 'unknown folder upload');
  assert.equal(r.allow(id(0), '/d/a.txt', 102), null);
});

test('runs untouched for longer than the ttl are gone', () => {
  const r = run({ ttlMs: 1000 });
  r.declare('r1', P, 0);
  assert.equal(r.allow('r1', '/d/a.txt', 1000), null);   // exactly ttl: still alive
  assert.equal(r.allow('r1', '/d/a.txt', 2001), 'unknown folder upload');
  assert.equal(r.size(), 0);
});
