// Pure helpers for resumable uploads: query validation, partial file names,
// sidecars, and the startup scan / periodic sweep of unfinished uploads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseUploadQuery, partName, sidecarName, isPartialName, nameTooLong,
  validateSidecar, readSidecar, writeSidecar, scanPartials, sweepPartials,
  PART_SUFFIX_MAX,
} from '../resume.js';

const ID = '0123456789abcdef0123456789abcdef';
const ID2 = 'fedcba9876543210fedcba9876543210';
const HOUR = 3600 * 1000, TTL = 24 * HOUR;
const q = (s) => parseUploadQuery(new URLSearchParams(s));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'resume-unit-'));

test('parseUploadQuery accepts a full query and a plain one', () => {
  assert.deepEqual(q(`id=${ID}&size=100&lastModified=1700000000000&offset=40&mode=keep`),
    { ok: true, id: ID, offset: 40, size: 100, lastModified: 1700000000000, mode: 'keep' });
  assert.deepEqual(q(`id=${ID}&size=0&lastModified=0`),
    { ok: true, id: ID, offset: null, size: 0, lastModified: 0, mode: null });
  assert.deepEqual(q(''), { ok: true, id: null, offset: null, size: null, lastModified: null, mode: null });
  assert.deepEqual(q('mode=replace'), { ok: true, id: null, offset: null, size: null, lastModified: null, mode: 'replace' });
});

test('parseUploadQuery rejects bad ids', () => {
  const bad = [
    ID.slice(1), ID + '0', ID.toUpperCase(), '../'.repeat(11).slice(0, 32),
    ID.slice(0, 29) + '/..', ID.slice(0, 31) + '/', ID.slice(0, 31) + '\\',
    ID.slice(0, 31) + '\0', '%2e%2e%2f' + ID.slice(0, 23), ID.slice(0, 28) + '%00',
    '０' + ID.slice(1), 'а' + ID.slice(1), ` ${ID}`, `${ID} `, '',
  ];
  for (const id of bad) {
    const sp = new URLSearchParams(); sp.set('id', id); sp.set('size', '1'); sp.set('lastModified', '1');
    assert.equal(parseUploadQuery(sp).ok, false, JSON.stringify(id));
  }
  // as it arrives over the wire
  assert.equal(q(`id=%2e%2e%2f${ID.slice(0, 23)}&size=1&lastModified=1`).ok, false);
  assert.equal(q(`id=${ID.slice(0, 28)}%00&size=1&lastModified=1`).ok, false);
  assert.equal(q(`id=${ID}&id=${ID2}&size=1&lastModified=1`).ok, false);
});

test('parseUploadQuery rejects bad numbers', () => {
  const bad = ['-1', '1.5', '0x10', '1e3', '', '+5', ' 5', '5 ', '9007199254740993', '12345678901234567', 'abc'];
  for (const key of ['offset', 'size', 'lastModified']) {
    for (const v of bad) {
      const sp = new URLSearchParams({ id: ID, size: '1', lastModified: '1', offset: '0' });
      sp.set(key, v);
      assert.equal(parseUploadQuery(sp).ok, false, `${key}=${JSON.stringify(v)}`);
    }
  }
  assert.equal(q(`id=${ID}&size=1&lastModified=1&offset=1&offset=2`).ok, false);
  assert.equal(q(`id=${ID}&size=1&size=2&lastModified=1`).ok, false);
  assert.equal(q(`id=${ID}&size=1&lastModified=1&lastModified=1`).ok, false);
  assert.equal(q(`id=${ID}&size=1&lastModified=1&mode=keep&mode=replace`).ok, false);
  assert.equal(q(`id=${ID}&size=9007199254740991&lastModified=1`).ok, true);
});

test('parseUploadQuery needs id for offset/size/lastModified and size+lastModified with id', () => {
  assert.equal(q('offset=0').ok, false);
  assert.equal(q('size=5').ok, false);
  assert.equal(q('lastModified=5').ok, false);
  assert.equal(q(`id=${ID}&lastModified=1`).ok, false);
  assert.equal(q(`id=${ID}&size=1`).ok, false);
  assert.equal(q(`id=${ID}`).ok, false);
});

test('partial names', () => {
  assert.equal(partName('a.iso', ID), `a.iso.${ID}.part`);
  assert.equal(sidecarName('a.iso', ID), `a.iso.${ID}.part.json`);
  for (const n of ['a.part', `a.${ID}.part`, `a.${ID}.part.json`, `a.${ID}.part.json.tmp`])
    assert.equal(isPartialName(n), true, n);
  // case-insensitive filesystems: x.PART is the same file as x.part
  for (const n of ['x.PART', 'x.Part.JSON', 'x.part.Json.TMP', `x.${ID}.PART`])
    assert.equal(isPartialName(n), true, n);
  for (const n of ['report.pdf', 'part', 'x.partial', 'x.part.txt', 'x.json'])
    assert.equal(isPartialName(n), false, n);
  assert.equal(PART_SUFFIX_MAX, Buffer.byteLength(`.${ID}.part.json.tmp`));
});

test('nameTooLong counts bytes, not characters', () => {
  assert.equal(nameTooLong('a'.repeat(200)), false);
  assert.equal(nameTooLong('日'.repeat(80)), true);
  assert.equal(nameTooLong('a'.repeat(255 - PART_SUFFIX_MAX)), false);
  assert.equal(nameTooLong('a'.repeat(256 - PART_SUFFIX_MAX)), true);
});

const good = () => ({
  v: 1, id: ID, path: '/docs/a.iso', name: 'a.iso', size: 100, lastModified: 1700000000000,
  created: 1700000001000, lastActivity: 1700000002000, resumes: 0, mode: null, state: 'open',
});

test('validateSidecar accepts a good one and rejects each bad field', () => {
  assert.deepEqual(validateSidecar(good()), good());
  assert.equal(validateSidecar({ ...good(), mode: 'keep' }).mode, 'keep');
  assert.equal(validateSidecar({ ...good(), mode: 'replace', state: 'finishing' }).state, 'finishing');
  const bad = {
    v: [2, '1', undefined], id: [ID.toUpperCase(), 'x', 5, undefined],
    path: ['docs/a.iso', '/docs/../a.iso', '/a\0.iso', '/..', 5, undefined],
    name: ['b.iso', '', undefined],
    size: [-1, 1.5, '5', Number.MAX_SAFE_INTEGER + 1, undefined],
    lastModified: [-1, 1.5, '5', undefined], created: [-1, 1.5, undefined],
    lastActivity: [-1, NaN, undefined], resumes: [-1, 0.5, undefined],
    mode: ['other', 5, undefined], state: ['done', null, undefined],
  };
  for (const [k, vals] of Object.entries(bad)) {
    for (const v of vals) {
      const o = good(); if (v === undefined) delete o[k]; else o[k] = v;
      assert.equal(validateSidecar(o), null, `${k}=${String(v)}`);
    }
  }
  for (const v of [null, undefined, 'x', 5, [], true]) assert.equal(validateSidecar(v), null);
  assert.equal(validateSidecar({ ...good(), path: '/a/b/c.iso', name: 'a.iso' }), null);
  for (const p of ['/a/./a.iso', '//a/a.iso', '/a//a.iso', '/a.iso/', '/a/b/../a.iso', '/./a.iso']) {
    assert.equal(validateSidecar({ ...good(), path: p, name: 'a.iso' }), null, p);
  }
  assert.deepEqual(validateSidecar({ ...good(), extra: 1 }), good());
});

test('readSidecar tolerates junk; writeSidecar round-trips atomically', async () => {
  const d = tmp();
  const f = path.join(d, `a.iso.${ID}.part.json`);
  assert.equal(await readSidecar(f), null);
  fs.writeFileSync(f, '{not json');
  assert.equal(await readSidecar(f), null);
  fs.writeFileSync(f, JSON.stringify({ v: 1 }));
  assert.equal(await readSidecar(f), null);
  await writeSidecar(f, good());
  assert.deepEqual(await readSidecar(f), good());
  assert.deepEqual(fs.readdirSync(d), [path.basename(f)]);
  await writeSidecar(f, { ...good(), resumes: 3 });
  assert.equal((await readSidecar(f)).resumes, 3);
  assert.deepEqual(fs.readdirSync(d), [path.basename(f)]);
  fs.rmSync(d, { recursive: true });
});

function seedPair(root, rel, id, over = {}, { part = true, side = true } = {}) {
  const dir = path.join(root, path.dirname(rel)), name = path.basename(rel);
  fs.mkdirSync(dir, { recursive: true });
  const meta = { ...good(), id, name, path: '/' + rel.split(path.sep).join('/'), ...over };
  if (part) fs.writeFileSync(path.join(dir, partName(name, id)), 'x'.repeat(10));
  if (side) fs.writeFileSync(path.join(dir, sidecarName(name, id)), JSON.stringify(meta));
  return meta;
}

test('sweepPartials removes expired, keeps fresh and busy ones', async () => {
  const root = tmp(), now = 1_800_000_000_000;
  const mk = (rel, id, age) => {
    seedPair(root, rel, id, { lastActivity: now - age });
    const dir = path.join(root, path.dirname(rel)), name = path.basename(rel);
    return { id, dir, name, part: path.join(dir, partName(name, id)), json: path.join(dir, sidecarName(name, id)),
             meta: { ...good(), id, name, path: '/' + rel, lastActivity: now - age } };
  };
  const ids = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)];
  const fresh = mk('fresh.bin', ids[0], 23 * HOUR), old = mk('docs/old.bin', ids[1], 25 * HOUR), busy = mk('busy.bin', ids[2], 30 * HOUR);
  const registry = new Map([fresh, old, busy].map((e) => [e.id, e]));
  const removed = await sweepPartials(registry, now, TTL, (id) => id === busy.id);
  assert.deepEqual(removed, ['/docs/old.bin']);
  assert.deepEqual([...registry.keys()].sort(), [fresh.id, busy.id].sort());
  assert.equal(fs.existsSync(old.part), false);
  assert.equal(fs.existsSync(old.json), false);
  for (const e of [fresh, busy]) { assert.equal(fs.existsSync(e.part), true); assert.equal(fs.existsSync(e.json), true); }
  assert.deepEqual(await sweepPartials(registry, now, TTL), ['/busy.bin']);
  assert.equal(registry.size, 1);
  fs.rmSync(root, { recursive: true });
});

test('scanPartials cleans up junk and keeps valid pairs', async () => {
  const root = tmp(), now = 1_800_000_000_000;
  const touch = (rel, body = 'x') => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
  const hex = (c) => c.repeat(32);
  // keepers
  seedPair(root, 'keep.iso', ID, { lastActivity: now - HOUR });
  seedPair(root, 'sub/deeper/k2.bin', ID2, { lastActivity: now - HOUR });
  // junk
  touch('a.part');
  touch('sub/b.part');
  touch('real.txt');
  touch('data.part.json', '{}');                              // not ours, left alone
  seedPair(root, 'orphan-side.bin', hex('1'), {}, { part: false });
  seedPair(root, 'orphan-part.bin', hex('2'), {}, { side: false });
  seedPair(root, 'corrupt.bin', hex('3'), {}, { side: false });
  touch(`corrupt.bin.${hex('3')}.part.json`, '{garbage');
  seedPair(root, 'expired.bin', hex('4'), { lastActivity: now - 25 * HOUR });
  touch(`stray.bin.${hex('5')}.part.json.tmp`);
  seedPair(root, 'liar.bin', hex('6'), { path: '/elsewhere/liar.bin' });
  seedPair(root, 'liar2.bin', hex('7'), { path: '/../liar2.bin' });
  seedPair(root, 'idmismatch.bin', hex('8'), { id: hex('9') });
  seedPair(root, 'namemismatch.bin', hex('a'), { name: 'other.bin', path: '/other.bin' });

  const { registry, removed } = await scanPartials(root, now, TTL);

  assert.deepEqual([...registry.keys()].sort(), [ID, ID2].sort());
  const e = registry.get(ID2);
  assert.equal(e.id, ID2);
  assert.equal(e.dir, path.join(root, 'sub', 'deeper'));
  assert.equal(e.name, 'k2.bin');
  assert.equal(e.part, path.join(e.dir, `k2.bin.${ID2}.part`));
  assert.equal(e.json, path.join(e.dir, `k2.bin.${ID2}.part.json`));
  assert.equal(e.meta.id, ID2);

  const left = [];
  const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) n.isDirectory() ? walk(path.join(d, n.name)) : left.push(path.relative(root, path.join(d, n.name))); };
  walk(root);
  assert.deepEqual(left.sort(), [
    'data.part.json', 'keep.iso.' + ID + '.part', 'keep.iso.' + ID + '.part.json', 'real.txt',
    path.join('sub', 'deeper', `k2.bin.${ID2}.part`), path.join('sub', 'deeper', `k2.bin.${ID2}.part.json`),
  ].sort());

  assert.ok(removed.length >= 10);
  assert.ok(removed.every((r) => r.startsWith('/') && !r.includes('\\')));
  assert.ok(removed.includes('/a.part') && removed.includes('/sub/b.part') && removed.includes('/expired.bin'));
  assert.ok(removed.every((r) => !/[0-9a-f]{32}/.test(r)), 'ids never appear in the removed list');
  fs.rmSync(root, { recursive: true });
});

test('scanPartials does not follow symlinks', async () => {
  const root = tmp(), outside = tmp(), now = 1_800_000_000_000;
  fs.writeFileSync(path.join(outside, 'x.part'), 'x');
  fs.symlinkSync(outside, path.join(root, 'link'));
  fs.symlinkSync(path.join(outside, 'x.part'), path.join(root, 'y.part'));
  const { registry } = await scanPartials(root, now, TTL);
  assert.equal(registry.size, 0);
  assert.equal(fs.existsSync(path.join(outside, 'x.part')), true);
  fs.rmSync(root, { recursive: true }); fs.rmSync(outside, { recursive: true });
});

test('scanPartials survives a file it cannot delete', { skip: process.getuid?.() === 0 }, async () => {
  const root = tmp(), now = 1_800_000_000_000, locked = path.join(root, 'locked');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'stuck.part'), 'x');
  fs.writeFileSync(path.join(root, 'gone.part'), 'x');
  seedPair(root, 'keep.iso', ID, { lastActivity: now - HOUR });
  fs.chmodSync(locked, 0o500);
  try {
    const { registry, removed } = await scanPartials(root, now, TTL);
    assert.deepEqual([...registry.keys()], [ID]);
    assert.deepEqual(removed, ['/gone.part']);
    assert.equal(fs.existsSync(path.join(locked, 'stuck.part')), true);
  } finally { fs.chmodSync(locked, 0o700); fs.rmSync(root, { recursive: true }); }
});

test('sweepPartials keeps an entry it cannot delete and carries on', { skip: process.getuid?.() === 0 }, async () => {
  const root = tmp(), now = 1_800_000_000_000, locked = path.join(root, 'locked');
  const old = { lastActivity: now - 25 * HOUR };
  const a = seedPair(root, 'locked/a.bin', ID, old), b = seedPair(root, 'b.bin', ID2, old);
  const entry = (rel, m) => { const dir = path.join(root, path.dirname(rel)), name = path.basename(rel);
    return { id: m.id, dir, name, part: path.join(dir, partName(name, m.id)), json: path.join(dir, sidecarName(name, m.id)), meta: m }; };
  const registry = new Map([[ID, entry('locked/a.bin', a)], [ID2, entry('b.bin', b)]]);
  fs.chmodSync(locked, 0o500);
  try {
    assert.deepEqual(await sweepPartials(registry, now, TTL), ['/b.bin']);
    assert.deepEqual([...registry.keys()], [ID]);
  } finally { fs.chmodSync(locked, 0o700); fs.rmSync(root, { recursive: true }); }
});

test('a lastActivity in the future cannot pin an upload forever', async () => {
  const root = tmp(), now = 1_800_000_000_000;
  seedPair(root, 'f.bin', ID, { lastActivity: now + 100 * HOUR });
  const { registry } = await scanPartials(root, now, TTL);
  assert.equal(registry.get(ID).meta.lastActivity, now);
  assert.deepEqual(await sweepPartials(registry, now + TTL, TTL), []);
  assert.deepEqual(await sweepPartials(registry, now + TTL + 1, TTL), ['/f.bin']);
  const e = { id: ID2, dir: root, name: 'g.bin', part: path.join(root, 'g.part'), json: path.join(root, 'g.json'),
              meta: { ...good(), lastActivity: now + 100 * HOUR } };
  const reg2 = new Map([[ID2, e]]);
  // a future stamp counts as 'now' in a sweep: not expired yet, and never ahead of the clock
  assert.deepEqual(await sweepPartials(reg2, now, TTL), []);
  assert.equal(reg2.size, 1);
  fs.rmSync(root, { recursive: true });
});

test('scanPartials leaves upper-case .PART files alone: only lower-case new-style names are ours', async () => {
  const root = tmp(), now = 1_800_000_000_000;
  fs.writeFileSync(path.join(root, 'x.PART'), 'user data');
  fs.writeFileSync(path.join(root, 'y.Part.JSON'), '{}');
  const { registry, removed } = await scanPartials(root, now, TTL);
  assert.equal(registry.size, 0);
  assert.deepEqual(removed, []);
  assert.equal(fs.readFileSync(path.join(root, 'x.PART'), 'utf8'), 'user data');
  assert.equal(fs.existsSync(path.join(root, 'y.Part.JSON')), true);
  fs.rmSync(root, { recursive: true });
});
