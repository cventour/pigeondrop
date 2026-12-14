// Pure helpers for folder uploads: path parsing, the depth check, env caps and
// the per-folder file tally.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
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
  for (const patch of [{ files: -1 }, { uploaded: 1.5 }, { leftOut: undefined }, { failed: 4 },
    { files: 4 }, { uploaded: 2, blocked: 1 }, { skipped: 2, uploaded: 1 }]) {
    const r = run();
    r.declare('r1', P, 0);
    assert.deepEqual(r.close('r1', { ...ok, ...patch }, 3), { ok: false, error: 'bad folder summary' }, JSON.stringify(patch));
  }
  const r = run();
  assert.deepEqual(r.close('r1', ok, 3), { ok: false, error: 'bad folder summary' });
  r.declare('r1', P, 0);
  assert.deepEqual(r.close('r1', ok, 3), { ok: true, declared: 2, bytes: 0 });
  assert.equal(r.allow('r1', '/d/b.txt', 1), 'folder upload is over');
  assert.deepEqual(r.close('r1', ok, 3), { ok: false, error: 'bad folder summary' });
});

test('runs keep at most 64 and evict the oldest idle one', () => {
  const r = run({ idleMs: 50 });
  const id = (n) => `r${n}`;
  for (let i = 0; i < 64; i++) r.declare(id(i), P, i);
  assert.equal(r.size(), 64);
  assert.equal(r.allow(id(0), '/d/a.txt', 100), null);   // run 0 is now the freshest
  r.declare('new', P, 101);
  assert.equal(r.size(), 64);
  assert.equal(r.allow(id(1), '/d/a.txt', 102), 'unknown folder upload');
  assert.equal(r.allow(id(0), '/d/a.txt', 102), null);
});

test('close ignores the client bytes and answers the saved bytes the server counted', () => {
  const r = run();
  r.declare('r1', P, 0);
  r.finish('r1', '/d/a.txt', 7);
  r.finish('r1', '/d/a.txt', 7);   // a replay does not count twice
  r.finish('r1', '/d/zzz.txt', 99);
  const counts = { files: 2, uploaded: 1, blocked: 0, skipped: 0, failed: 0, bytes: 5000, leftOut: 0 };
  assert.deepEqual(r.close('r1', counts, 3), { ok: true, declared: 2, bytes: 7 });
});

test('close checks the destination, the totals against the declared count and leftOut against the cap', () => {
  const ok = { files: 2, uploaded: 1, blocked: 1, skipped: 0, failed: 0, leftOut: 3 };
  const tries = [[ok, '/other'], [{ ...ok, files: 1 }, '/d'], [{ ...ok, files: 3 }, '/d'], [{ ...ok, failed: 1 }, '/d'],
    [{ ...ok, leftOut: 4 }, '/d'], [{ ...ok, leftOut: 2 ** 60 }, '/d']];
  for (const [counts, dest] of tries) {
    const r = run();
    r.declare('r1', P, 0, '/d');
    assert.deepEqual(r.close('r1', counts, 3, dest), { ok: false, error: 'bad folder summary' }, JSON.stringify([counts, dest]));
  }
  const r = run();
  r.declare('r1', P, 0, '/d');
  assert.deepEqual(r.close('r1', ok, 3, '/d'), { ok: true, declared: 2, bytes: 0 });
});

test('a run declared with a destination judges paths by the part below it', () => {
  const r = run();
  r.declare('r1', P, 0, '/d');
  assert.equal(r.allow('r1', '/d/a.txt', 1), null);
  assert.equal(r.allow('r1', '/d/zzz.txt', 1), 'not part of this folder upload');
  assert.equal(r.allow('r1', '/e/a.txt', 1), 'not part of this folder upload');
  r.finish('r1', '/d/a.txt', 1);
  assert.equal(r.allow('r1', '/d/a.txt', 2), 'already uploaded in this folder upload');
});

test('a full table refuses a new run unless one has been idle longer than idleMs', () => {
  const r = run({ idleMs: 100 });
  for (let i = 0; i < 64; i++) r.declare(`r${i}`, P, i);
  assert.deepEqual(r.declare('new', P, 100), { ok: false, error: 'too many folder uploads in progress' });
  assert.equal(r.size(), 64);
  assert.equal(r.allow('r0', '/d/a.txt', 100), null);   // r0 is now fresh
  assert.equal(r.declare('new', P, 101).ok, false);   // r1 idle for exactly 100: not "more than"
  assert.deepEqual(r.declare('new', P, 103), { ok: true });   // r1 is, and goes; r2 stays
  assert.equal(r.size(), 64);
  assert.equal(r.allow('r1', '/d/a.txt', 103), 'unknown folder upload');
  assert.equal(r.allow('r2', '/d/a.txt', 103), null);
  assert.equal(r.allow('r0', '/d/a.txt', 103), null);
});

test('a run with a PUT in flight is not evicted however long it has been idle, and is touched when it ends', () => {
  const r = run({ idleMs: 100 });
  for (let i = 0; i < 64; i++) r.declare(`r${i}`, P, i);
  r.begin('r0', 1);
  r.begin('r0', 2);   // two PUTs at once
  r.begin('nope', 2); // unknown runs are ignored
  r.end('nope', 2);
  assert.deepEqual(r.declare('new', P, 1000), { ok: true });   // r1 went, not r0
  assert.equal(r.allow('r1', '/d/a.txt', 1000), 'unknown folder upload');
  r.end('r0', 1001);
  assert.equal(r.declare('n2', P, 1002).ok, true);   // r2 goes; r0 is still in flight (one left)
  r.end('r0', 1003);
  for (let i = 3; i < 64; i++) r.declare(`x${i}`, P, 1004);   // fill up again, evicting idle old runs
  assert.equal(r.allow('r0', '/d/a.txt', 1004), null);   // touched at 1003, so not idle yet
});

test('a full table of runs all in flight refuses a new one', () => {
  const r = run({ idleMs: 10 });
  for (let i = 0; i < 64; i++) { r.declare(`r${i}`, P, 0); r.begin(`r${i}`, 0); }
  assert.deepEqual(r.declare('new', P, 1000), { ok: false, error: 'too many folder uploads in progress' });
  r.end('r5', 1000);
  assert.equal(r.declare('new', P, 1005).ok, false);   // r5 was touched at 1000: not idle for more than 10 yet
  assert.equal(r.declare('new', P, 1011).ok, true);
});

test('runs untouched for longer than the ttl are gone', () => {
  const r = run({ ttlMs: 1000 });
  r.declare('r1', P, 0);
  assert.equal(r.allow('r1', '/d/a.txt', 1000), null);   // exactly ttl: still alive
  assert.equal(r.allow('r1', '/d/a.txt', 2001), 'unknown folder upload');
  assert.equal(r.size(), 0);
});

// --- the browser-side folder helpers, loaded the way the pager is ------------
const fc = { TextEncoder };   // a bare vm context has none; browsers do
vm.runInNewContext(fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'folder-client.js'), 'utf8')
  + ';this.isHiddenOrSystem = isHiddenOrSystem; this.segmentProblem = segmentProblem; this.classifyEntries = classifyEntries;'
  + 'this.panelSummary = panelSummary; this.leftOutText = leftOutText; this.summaryTitle = summaryTitle; this.summaryLine = summaryLine; this.hiddenNote = hiddenNote;', fc);

const f = (p, size = 10) => ({ path: p, size });
const js = (x) => JSON.parse(JSON.stringify(x));   // vm objects come from another realm
const cls = (entries, o = {}) => js(fc.classifyEntries(entries, { leaveOutHidden: true, maxDepth: 16, maxFiles: 5000, baseDepth: 0, ...o }));

test('isHiddenOrSystem: dot names and the system list, any case', () => {
  for (const n of ['.git', '.DS_Store', '.', 'Thumbs.db', 'THUMBS.DB', 'desktop.ini', 'Desktop.INI', 'ehthumbs.db',
    '__MACOSX', '__macosx', '$RECYCLE.BIN', '$recycle.bin', 'System Volume Information', 'system volume information'])
    assert.equal(fc.isHiddenOrSystem(n), true, n);
  for (const n of ['a.txt', 'notes..txt', 'thumbs.db.txt', 'my.git', 'System Volume']) assert.equal(fc.isHiddenOrSystem(n), false, n);
});

test('segmentProblem mirrors the server rules', () => {
  const p = fc.segmentProblem;
  for (const s of ['', '.', '..', ' a', 'a ', 'a/b', 'a\\b', 'a\0b', 'a%2eb', 'a%2Fb', 'x.part', 'x.PART.json', 'x.part.json.tmp', 'x'.repeat(201)])
    assert.equal(p(s, true), 'name not allowed', JSON.stringify(s));
  assert.equal(p('x.' + 'ab'.repeat(16), true), 'name not allowed');
  assert.equal(p('x.' + 'ab'.repeat(16), false), null);
  for (const s of ['a', 'notes..txt', 'a..b', 'café.txt', '100%', '%zz']) assert.equal(p(s, true), null, s);
  assert.equal(p('x'.repeat(200), true), null);
  assert.equal(p('é'.repeat(100), true), null);          // 200 bytes + 47 fits
  assert.equal(p('é'.repeat(105), true), 'name too long'); // 210 bytes + 47 does not
  assert.equal(p('é'.repeat(105), false), null);           // a folder has no suffix to leave room for
  assert.equal(p('é'.repeat(128), false), 'name too long'); // 256 bytes
  assert.equal(p('é'.repeat(127), false), null);            // 254 bytes
});

test('classifyEntries keeps ordinary files and counts folders, bytes', () => {
  const r = cls([f('top/a.txt', 5), f('top/sub/b.txt', 7), f('top/sub/deep/c.txt', 1)]);
  assert.equal(r.included.length, 3);
  assert.deepEqual(r.leftOut, []);
  assert.deepEqual(r.counts, { files: 3, folders: 3 });
  assert.equal(r.totalBytes, 13);
  assert.equal(r.overFiles, false);
});

test('classifyEntries lists a hidden folder once with its file count', () => {
  const r = cls([f('top/a.txt'), f('top/.git/HEAD'), f('top/.git/objects/ab/cd'), f('top/.git/objects/ef'), f('top/.DS_Store')]);
  assert.deepEqual(r.included.map((e) => e.path), ['top/a.txt']);
  assert.deepEqual(r.leftOut, [
    { path: 'top/.git/', reason: 'hidden or system file', count: 3 },
    { path: 'top/.DS_Store', reason: 'hidden or system file' },
  ]);
  assert.deepEqual(r.counts, { files: 1, folders: 1 });
});

test('classifyEntries keeps hidden files when the box is unticked', () => {
  const r = cls([f('top/a.txt'), f('top/.git/HEAD'), f('top/.DS_Store')], { leaveOutHidden: false });
  assert.equal(r.included.length, 3);
  assert.deepEqual(r.leftOut, []);
});

test('classifyEntries leaves out names the server would refuse even when unticked', () => {
  const long = 'é'.repeat(105);
  const r = cls([f('top/ok.txt'), f('top/a.part'), f('top/ ' + 'x'), f('top/x.' + 'ab'.repeat(16)), f('top/' + long),
    f('top/bad%2Fname/x.txt'), f('top/bad%2Fname/y.txt'), f('top/notes..txt')], { leaveOutHidden: false });
  assert.deepEqual(r.included.map((e) => e.path), ['top/ok.txt', 'top/notes..txt']);
  assert.deepEqual(r.leftOut, [
    { path: 'top/a.part', reason: 'name not allowed' },
    { path: 'top/ x', reason: 'name not allowed' },
    { path: 'top/x.' + 'ab'.repeat(16), reason: 'name not allowed' },
    { path: 'top/' + long, reason: 'name too long' },
    { path: 'top/bad%2Fname/', reason: 'name not allowed', count: 2 },
  ]);
});

test('classifyEntries leaves out files that are too deep, counting baseDepth', () => {
  const entries = [f('top/a.txt'), f('top/b/c.txt'), f('top/b/c/d.txt')];
  let r = cls(entries, { maxDepth: 3 });
  assert.deepEqual(r.leftOut, []);
  r = cls(entries, { maxDepth: 3, baseDepth: 1 });
  assert.deepEqual(r.included.map((e) => e.path), ['top/a.txt', 'top/b/c.txt']);
  assert.deepEqual(r.leftOut, [{ path: 'top/b/c/d.txt', reason: 'too deep' }]);
});

test('classifyEntries leaves out empty folders and ignores non-empty dir entries', () => {
  const r = cls([f('top/a.txt'), { path: 'top/empty', dir: true, empty: true }, { path: 'top/sub', dir: true },
    { path: 'top/.git/refs', dir: true, empty: true }, f('top/.git/HEAD')]);
  assert.deepEqual(r.included.map((e) => e.path), ['top/a.txt']);
  assert.deepEqual(r.leftOut, [
    { path: 'top/empty/', reason: 'empty folder' },
    { path: 'top/.git/', reason: 'hidden or system file', count: 1 },
  ]);
});

test('classifyEntries flags more files than the cap', () => {
  const three = [f('t/a'), f('t/b'), f('t/c')];
  assert.equal(cls(three, { maxFiles: 3 }).overFiles, false);
  assert.equal(cls(three, { maxFiles: 2 }).overFiles, true);
});

test('text builders', () => {
  const size = (n) => n + ' B';
  assert.deepEqual(js(fc.leftOutText([
    { path: 'top/.git/', reason: 'hidden or system file', count: 1903 },
    { path: 'top/x/', reason: 'name not allowed', count: 1 },
    { path: 'top/a/.DS_Store', reason: 'hidden or system file' },
    { path: 'top/a/b.part', reason: 'name not allowed' },
    { path: 'top/e/', reason: 'empty folder' },
  ])), ['.git/ (1,903 files)', 'x/ (1 file, name not allowed)', 'a/.DS_Store',
    'a/b.part (name not allowed)', 'e/ (empty folder)']);
  assert.equal(fc.panelSummary({ counts: { files: 1214, folders: 12 }, totalBytes: 5, leftOut: [1, 2] }, size), '1,214 files in 12 folders · 5 B · 2 left out');
  assert.equal(fc.panelSummary({ counts: { files: 1, folders: 1 }, totalBytes: 5, leftOut: [] }, size), '1 file in 1 folder · 5 B');
  assert.equal(fc.summaryTitle('top', 87, 214), 'top/ · file 87 of 214');
  assert.equal(fc.summaryTitle('top', 87, 1214), 'top/ · file 87 of 1,214');
  const base = { doneBytes: '731 MB', totalBytes: '1.8 GB', uploaded: 86, blocked: 1, skipped: 2, failed: 0, scanOn: true };
  const fmt = (x) => x;
  assert.equal(fc.summaryLine(base, fmt), '731 MB of 1.8 GB · scanned 86 · blocked 1 · already there, skipped 2 · failed 0');
  assert.equal(fc.summaryLine({ ...base, scanOn: false, uploaded: 1500 }, fmt), '731 MB of 1.8 GB · uploaded 1,500 · blocked 1 · already there, skipped 2 · failed 0');
  assert.equal(fc.hiddenNote(12), '12 hidden files uploaded; the list does not show hidden files');
  assert.equal(fc.hiddenNote(1), '1 hidden file uploaded; the list does not show hidden files');
  assert.equal(fc.hiddenNote(1200), '1,200 hidden files uploaded; the list does not show hidden files');
});

test('segmentProblem agrees with the server for every name, as folder and as file', () => {
  const HEXN = 'x.' + 'ab'.repeat(16);
  const names = ['é'.repeat(105), 'é'.repeat(128), 'é'.repeat(127), '%41', 'x.part', 'x.part.json', 'x.PART.JSON.tmp', HEXN, ' a', 'a ', 'notes..txt',
    '..', '.', 'a\\b', 'a/b', 'a\0b', '', 'ok', 'x'.repeat(200), 'x'.repeat(201), 'x'.repeat(205), 'é'.repeat(100)];
  for (const n of names) {
    const asFolder = checkSegments([n, 'f'], { maxDepth: 16 }).ok;
    const asFile = checkSegments([n], { maxDepth: 16 }).ok;
    assert.equal(fc.segmentProblem(n, false) === null, asFolder, 'folder ' + JSON.stringify(n.slice(0, 12)) + n.length);
    assert.equal(fc.segmentProblem(n, true) === null, asFile, 'file ' + JSON.stringify(n.slice(0, 12)) + n.length);
  }
});

test('classifyEntries omits the count for an empty folder with a bad name', () => {
  const r = cls([f('top/ok'), { path: 'top/.cache', dir: true, empty: true }]);
  assert.deepEqual(r.leftOut, [{ path: 'top/.cache/', reason: 'hidden or system file' }]);
  assert.deepEqual(js(fc.leftOutText(r.leftOut)), ['.cache/']);
});
