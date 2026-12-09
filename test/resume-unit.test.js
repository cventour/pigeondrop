// Pure helpers for resumable uploads: query validation, partial file names,
// sidecars, and the startup scan / periodic sweep of unfinished uploads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import {
  parseUploadQuery, partName, sidecarName, isPartialName, nameTooLong,
  validateSidecar, readSidecar, writeSidecar, scanPartials, sweepPartials,
  PART_SUFFIX_MAX, redactId, pickEvictable, outstandingBytes, enoughSpace,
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

// --- the browser-side helpers, loaded the way the pager is -------------------
const rc = {};
vm.runInNewContext(fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'resume-client.js'), 'utf8')
  + ';this.newUploadId = newUploadId; this.backoffDelay = backoffDelay; this.RETRY_GIVE_UP_MS = RETRY_GIVE_UP_MS;'
  + 'this.classifyFailure = classifyFailure; this.onMismatch = onMismatch; this.resumedText = resumedText; this.shouldWatchStall = shouldWatchStall; this.onUnknown = onUnknown; this.countsAsResume = countsAsResume; this.retryContinues = retryContinues; this.allBytesSent = allBytesSent; this.retryReset = retryReset;'
  + 'this.RESPONSE_WAIT_MS = RESPONSE_WAIT_MS; this.responseWaitMs = responseWaitMs; this.makeResponseWatch = makeResponseWatch; this.retryWindowOver = retryWindowOver; this.stopClass = stopClass;'
  + 'this.onAnswerTimeout = onAnswerTimeout; this.scanWaitOver = scanWaitOver; this.SCAN_GIVE_UP_MS = SCAN_GIVE_UP_MS; this.scanStopView = scanStopView; this.answerExpiry = answerExpiry; this.gaveUpView = gaveUpView; this.resumeProgress = resumeProgress; this.stuckStopView = stuckStopView;', rc);

test('newUploadId: 32 lowercase hex from 16 bytes of the given source', () => {
  let asked = 0;
  const id = rc.newUploadId((a) => { asked = a.length; for (let i = 0; i < a.length; i++) a[i] = i * 17; return a; });
  assert.equal(asked, 16);
  assert.equal(id, '00112233445566778899aabbccddeeff');
  const real = rc.newUploadId((a) => crypto.getRandomValues(a));
  assert.match(real, /^[0-9a-f]{32}$/);
  assert.notEqual(real, rc.newUploadId((a) => crypto.getRandomValues(a)));
});

test('backoffDelay: 2, 4, 8, 16, 32 s then 60 s, plus up to 10% jitter', () => {
  const base = [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000];
  base.forEach((b, n) => {
    assert.equal(rc.backoffDelay(n, () => 0), b);
    const hi = rc.backoffDelay(n, () => 0.999999);
    assert.ok(hi >= b && hi < b * 1.1, `attempt ${n}: ${hi}`);
  });
  assert.equal(rc.RETRY_GIVE_UP_MS, 30 * 60 * 1000);
});

test('classifyFailure: the table', () => {
  const c = (o) => rc.classifyFailure(o);
  assert.equal(c({ networkError: true }), 'retry');
  assert.equal(c({ stalled: true }), 'retry');
  assert.equal(c({ status: 500 }), 'retry');
  assert.equal(c({ status: 503, error: 'busy' }), 'retry');
  assert.equal(c({ status: 507, error: 'not enough free disk space' }), 'fatal');
  assert.equal(c({ status: 502, error: 'scan failed' }), 'verdict');
  assert.equal(c({ status: 502 }), 'retry');
  assert.equal(c({ status: 422 }), 'verdict');
  assert.equal(c({ status: 429 }), 'fatal');
  assert.equal(c({ status: 409, error: 'exists' }), 'fatal');
  assert.equal(c({ status: 409, error: 'resume mismatch' }), 'mismatch');
  assert.equal(c({ status: 404, error: 'unknown upload' }), 'unknown');
  assert.equal(c({ status: 404 }), 'fatal');
  for (const s of [400, 411, 413]) assert.equal(c({ status: s }), 'fatal');
});

test('onMismatch: continue once when the server holds a different amount', () => {
  const m = (o) => rc.onMismatch(o);
  assert.equal(m({ heldBefore: 10, headStatus: 200, headHeld: 20, alreadyRetried: false }), 'continue');
  assert.equal(m({ heldBefore: 10, headStatus: 200, headHeld: 10, alreadyRetried: false }), 'restart');
  assert.equal(m({ heldBefore: 10, headStatus: 200, headHeld: 20, alreadyRetried: true }), 'restart');
  assert.equal(m({ heldBefore: 10, headStatus: 404, headHeld: null, alreadyRetried: false }), 'restart');
});

test('resumedText', () => {
  assert.equal(rc.resumedText(0), '');
  assert.equal(rc.resumedText(1), 'resumed once');
  assert.equal(rc.resumedText(2), 'resumed twice');
  assert.equal(rc.resumedText(3), 'resumed 3 times');
  assert.equal(rc.resumedText(12), 'resumed 12 times');
});

test('shouldWatchStall: only a request that has bytes to send can stall', () => {
  assert.equal(rc.shouldWatchStall(1), true);
  assert.equal(rc.shouldWatchStall(10 * 1024 * 1024), true);
  assert.equal(rc.shouldWatchStall(0), false);
});

test('onUnknown: never re-send a file whose bytes all went; restart at most once in a row', () => {
  const u = (o) => rc.onUnknown(o);
  assert.equal(u({ allBytesSent: true, restartedAlready: false }), 'check');
  assert.equal(u({ allBytesSent: true, restartedAlready: true }), 'check');
  assert.equal(u({ allBytesSent: false, restartedAlready: false }), 'restart');
  assert.equal(u({ allBytesSent: false, restartedAlready: true }), 'stop');
});

test('countsAsResume: every continuation with bytes, including from offset 0; never the first PUT or an empty one', () => {
  const c = (o) => rc.countsAsResume(o);
  assert.equal(c({ started: true, bodyBytes: 10 }), true);
  assert.equal(c({ started: false, bodyBytes: 10 }), false);
  assert.equal(c({ started: true, bodyBytes: 0 }), false);
  assert.equal(c({ started: false, bodyBytes: 0 }), false);
});

test('pickEvictable takes the oldest idle entry, skipping busy, recent and skipped ones', () => {
  const now = 1_000_000, MIN5 = 300_000;
  const reg = new Map([
    ['a', { id: 'a', meta: { lastActivity: now - 400_000 } }],
    ['b', { id: 'b', meta: { lastActivity: now - 900_000 } }],
    ['c', { id: 'c', meta: { lastActivity: now - 10_000 } }],
    ['d', { id: 'd', meta: { lastActivity: now + 5_000_000 } }],   // a future stamp is just-touched
  ]);
  assert.equal(pickEvictable(reg, now, MIN5).id, 'b');
  assert.equal(pickEvictable(reg, now, MIN5, (id) => id === 'b').id, 'a');
  assert.equal(pickEvictable(reg, now, MIN5, () => false, new Set(['b'])).id, 'a');
  assert.equal(pickEvictable(reg, now, MIN5, (id) => id !== 'c'), null);
  assert.equal(pickEvictable(new Map(), now, MIN5), null);
});

test('outstandingBytes sums what the other partials still owe, never below zero', () => {
  assert.equal(outstandingBytes([]), 0);
  assert.equal(outstandingBytes([{ size: 100, held: 40 }, { size: 50, held: 0 }]), 110);
  assert.equal(outstandingBytes([{ size: 100, held: 100 }, { size: 10, held: 20 }]), 0);
});

test('enoughSpace: room, no room because of promised bytes, and exactly equal', () => {
  assert.equal(enoughSpace(1000, 400, 500), true);
  assert.equal(enoughSpace(1000, 400, 700), false);
  assert.equal(enoughSpace(900, 400, 500), true);     // exactly equal fits
  assert.equal(enoughSpace(899, 400, 500), false);
  assert.equal(enoughSpace(400, 400), true);
  // five 4 GB partials against 5 GB free: the second is already too much
  const GB = 1024 ** 3;
  assert.equal(enoughSpace(5 * GB, 4 * GB, outstandingBytes([{ size: 4 * GB, held: 0 }])), false);
});

test('retryContinues: a full disk keeps the upload id, so Retry continues from the held bytes', () => {
  assert.equal(rc.retryContinues({ status: 507 }), true);
  for (const status of [400, 404, 409, 413, 422, 429, 500, 502, 503]) assert.equal(rc.retryContinues({ status }), false, String(status));
  assert.equal(rc.classifyFailure({ status: 507 }), 'fatal');
});

test('Retry after a 507 whose HEAD finds nothing starts a fresh upload, not "may already be saved"', () => {
  const size = 5000;
  // the 507 came on the first PUT: the body was drained, so everything counted as sent
  const st = { started: true, allSent: true, held: 0, loaded: size, restarted: true };
  assert.equal(rc.onUnknown({ allBytesSent: rc.allBytesSent({ ...st, size }), restartedAlready: st.restarted }), 'check');   // without the reset
  Object.assign(st, rc.retryReset());
  const v = rc.onUnknown({ allBytesSent: rc.allBytesSent({ ...st, size }), restartedAlready: st.restarted });
  assert.equal(v, 'restart');
  // and a partial that is still there: nothing changes, resume() asks HEAD and continues
  assert.equal(rc.allBytesSent({ started: true, allSent: false, held: 0, loaded: 0, size }), false);
  assert.equal(rc.allBytesSent({ started: true, allSent: false, held: size, loaded: 0, size }), true);
});

test('redactId hides the id in partial-shaped names and leaves other text alone', () => {
  assert.equal(redactId(`/a/big.bin.${ID}.part`), '/a/big.bin.<id>.part');
  assert.equal(redactId(`big.bin.${ID}.part.json`), 'big.bin.<id>.part.json');
  assert.equal(redactId(`big.bin.${ID}.part.json.tmp`), 'big.bin.<id>.part.json.tmp');
  assert.equal(redactId(`/d.${ID}.part/x`), '/d.<id>.part/x');
  assert.equal(redactId('/plain/name.txt'), '/plain/name.txt');
  assert.equal(redactId(`/x.${ID}`), `/x.${ID}`);          // not partial-shaped: other rules handle it
  assert.equal(redactId(undefined), undefined);
  assert.equal(redactId(42), 42);
});

test('scanPartials deletes only its own stale sidecar temp files', async () => {
  const root = tmp(), now = 1_800_000_000_000;
  const touch = (rel) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), 'x'); };
  touch('notes.part.json.tmp');                              // a user's file that only looks like one
  touch(`sub/short.${'a'.repeat(31)}.part.json.tmp`);
  touch(`UP.${'A'.repeat(32)}.part.json.tmp`);
  touch(`x.${ID}.part.json.tmp`);                            // ours
  touch(`sub/y.bin.${ID2}.part.json.tmp`);                   // ours
  const { removed } = await scanPartials(root, now, TTL);
  assert.ok(fs.existsSync(path.join(root, 'notes.part.json.tmp')));
  assert.ok(fs.existsSync(path.join(root, 'sub', `short.${'a'.repeat(31)}.part.json.tmp`)));
  assert.ok(fs.existsSync(path.join(root, `UP.${'A'.repeat(32)}.part.json.tmp`)));
  assert.ok(!fs.existsSync(path.join(root, `x.${ID}.part.json.tmp`)));
  assert.ok(!fs.existsSync(path.join(root, 'sub', `y.bin.${ID2}.part.json.tmp`)));
  assert.deepEqual(removed.sort(), ['/sub/y.bin', '/x']);
  fs.rmSync(root, { recursive: true });
});

// A fake clock: timers fire only when the test advances time.
function fakeClock() {
  let now = 0, next = 1; const timers = new Map();
  return {
    setT: (fn, ms) => { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearT: (id) => { timers.delete(id); },
    tick(ms) { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } },
  };
}

test('responseWaitMs: armed for an empty body or once the body is sent, not while sending', () => {
  assert.equal(rc.RESPONSE_WAIT_MS, 60000);
  assert.equal(rc.responseWaitMs({ bodyBytes: 0, uploadDone: false }), 60000);
  assert.equal(rc.responseWaitMs({ bodyBytes: 500, uploadDone: true }), 60000);
  assert.equal(rc.responseWaitMs({ bodyBytes: 500, uploadDone: false }), null);
});

test('response watch: expires after the wait, and an answer cancels it', () => {
  const c = fakeClock(); const w = rc.makeResponseWatch(c.setT, c.clearT);
  let expired = 0;
  w.arm(rc.responseWaitMs({ bodyBytes: 0, uploadDone: false }), () => expired++);
  assert.equal(w.pending(), true);
  c.tick(59999); assert.equal(expired, 0);
  c.tick(1); assert.equal(expired, 1); assert.equal(w.pending(), false);
  w.arm(60000, () => expired++);
  c.tick(30000); w.answer(); c.tick(120000);
  assert.equal(expired, 1);
  w.arm(null, () => expired++);                 // nothing due: nothing armed
  assert.equal(w.pending(), false);
  c.tick(120000); assert.equal(expired, 1);
});

test('repeated response timeouts back off and give up after the 30-minute window', () => {
  const c = fakeClock(); const w = rc.makeResponseWatch(c.setT, c.clearT);
  let now = 0, failingSince = null, attempt = 0, gaveUp = false; const waits = [];
  const expire = () => {
    if (failingSince === null) failingSince = now;
    if (rc.retryWindowOver({ failingSince, now })) { gaveUp = true; return; }
    const d = rc.backoffDelay(attempt++, () => 0); waits.push(d);
    now += d; c.tick(d);                          // wait out the backoff, then ask again
    w.arm(rc.responseWaitMs({ bodyBytes: 0, uploadDone: false }), () => { now += 60000; expire(); });
  };
  w.arm(60000, () => { now += 60000; expire(); });
  c.tick(60000);
  for (let i = 0; i < 100 && !gaveUp; i++) c.tick(60000);
  assert.deepEqual(waits.slice(0, 6), [2000, 4000, 8000, 16000, 32000, 60000]);
  assert.equal(gaveUp, true);
  assert.equal(rc.retryWindowOver({ failingSince: null, now: 1e12 }), false);
  assert.equal(rc.retryWindowOver({ failingSince: 0, now: 30 * 60 * 1000 }), false);
  assert.equal(rc.retryWindowOver({ failingSince: 0, now: 30 * 60 * 1000 + 1 }), true);
});

test('stopClass: may-already-be-saved is a warning, the rest are errors', () => {
  assert.equal(rc.stopClass('check'), 'maybe');
  assert.equal(rc.stopClass('stop'), 'err');
  assert.equal(rc.stopClass(undefined), 'err');
});

test('onAnswerTimeout: the table', () => {
  const t = (o) => rc.onAnswerTimeout({ size: 100, ...o });
  assert.equal(t({ headStatus: 200, state: 'scanning', held: 100 }), 'keep-waiting');
  assert.equal(t({ headStatus: 200, state: 'saved', held: 100 }), 'ask-again');
  assert.equal(t({ headStatus: 200, state: 'open', held: 100 }), 'ask-again');   // all held, finalise not started
  assert.equal(t({ headStatus: 200, state: 'open', held: 40 }), 'resume');       // proxy still holds bytes
  assert.equal(t({ headStatus: 200, held: 100 }), 'ask-again');                  // old server, no state header
  assert.equal(t({ headStatus: 404 }), 'unknown');
  assert.equal(t({ networkError: true }), 'silent');
  assert.equal(t({ headStatus: 500 }), 'silent');
  assert.equal(t({ headStatus: 503 }), 'silent');
  assert.equal(t({ headStatus: 200, held: null }), 'silent');
});

test('keep-waiting re-arms the watch and never aborts; the failure clock stays untouched', () => {
  const c = fakeClock(); const w = rc.makeResponseWatch(c.setT, c.clearT);
  let aborts = 0, expiries = 0; const st = { failingSince: null, scanSince: null, attempt: 0 };
  let now = 0;
  const onExpire = () => {
    expiries++;
    const v = rc.onAnswerTimeout({ headStatus: 200, state: 'scanning', held: 100, size: 100 });
    if (v === 'keep-waiting') { if (st.scanSince === null) st.scanSince = now; w.arm(rc.RESPONSE_WAIT_MS, onExpire); }
    else aborts++;
  };
  w.arm(rc.responseWaitMs({ bodyBytes: 0, uploadDone: false }), onExpire);
  for (let i = 0; i < 5; i++) { now += 60000; c.tick(60000); }
  assert.equal(expiries, 5); assert.equal(aborts, 0); assert.equal(w.pending(), true);
  assert.equal(st.failingSince, null); assert.equal(st.attempt, 0);
  assert.equal(rc.retryWindowOver({ failingSince: st.failingSince, now: 1e12 }), false);
  assert.equal(rc.scanWaitOver({ scanSince: st.scanSince, now }), false);
});

test('scanWaitOver: 30 minutes on its own clock', () => {
  assert.equal(rc.SCAN_GIVE_UP_MS, 30 * 60 * 1000);
  assert.equal(rc.scanWaitOver({ scanSince: null, now: 1e12 }), false);
  assert.equal(rc.scanWaitOver({ scanSince: 1000, now: 1000 + 30 * 60 * 1000 - 1 }), false);
  assert.equal(rc.scanWaitOver({ scanSince: 1000, now: 1000 + 30 * 60 * 1000 }), false);
  assert.equal(rc.scanWaitOver({ scanSince: 1000, now: 1000 + 30 * 60 * 1000 + 1 }), true);
});

test('a failing connection still gives up through the old path', () => {
  assert.equal(rc.retryWindowOver({ failingSince: 0, now: rc.RETRY_GIVE_UP_MS + 1 }), true);
  assert.equal(rc.onAnswerTimeout({ headStatus: 500, size: 1 }), 'silent');
  assert.deepEqual({ ...rc.gaveUpView('no answer from the server') }, { cls: 'err', text: 'no answer from the server \u00b7 gave up retrying' });
});

test('scan too long: warning style, exact text and button, not an error', () => {
  const v = rc.scanStopView();
  assert.deepEqual({ ...v }, { cls: 'maybe', text: 'scan is taking too long, check the file list', button: 'Check again' });
  assert.notEqual(v.cls, 'err');
  assert.equal(rc.stopClass('scan'), 'maybe');
});

test('answerExpiry: scanning clears the failure clock and keeps its own; stale HEAD ignored', () => {
  const T = 1000, now = T + 29 * 60 * 1000;
  const scan = { status: 200, state: 'scanning', held: 10 };
  // an earlier blip left failingSince set; a long scan must not feed it
  let r = rc.answerExpiry({ settled: false, head: scan, size: 10, scanSince: T, failingSince: T, attempt: 3, now });
  assert.deepEqual({ ...r }, { action: 'keep-waiting', scanSince: T, failingSince: null, attempt: 0 });
  assert.equal(rc.retryWindowOver({ failingSince: r.failingSince, now: now + 3600000 }), false);
  // first keep-waiting starts the scan clock
  r = rc.answerExpiry({ settled: false, head: scan, size: 10, scanSince: null, failingSince: T, attempt: 1, now });
  assert.equal(r.scanSince, now);
  // past 30 minutes of scanning
  r = rc.answerExpiry({ settled: false, head: scan, size: 10, scanSince: T, failingSince: null, attempt: 0, now: T + rc.SCAN_GIVE_UP_MS + 1 });
  assert.equal(r.action, 'too-long');
  // stale HEAD after the request settled
  r = rc.answerExpiry({ settled: true, head: scan, size: 10, scanSince: null, failingSince: T, attempt: 2, now });
  assert.deepEqual({ ...r }, { action: 'ignore', scanSince: null, failingSince: T, attempt: 2 });
  // other answers leave the clocks alone
  r = rc.answerExpiry({ settled: false, head: { networkError: true }, size: 10, scanSince: null, failingSince: T, attempt: 2, now });
  assert.deepEqual({ ...r }, { action: 'silent', scanSince: null, failingSince: T, attempt: 2 });
  for (const [head, action] of [[{ status: 200, state: 'saved', held: 10 }, 'ask-again'], [{ status: 200, state: 'open', held: 4 }, 'resume'], [{ status: 404 }, 'unknown']])
    assert.equal(rc.answerExpiry({ settled: false, head, size: 10, scanSince: null, failingSince: null, attempt: 0, now }).action, action);
});

// --- a proxy that takes the body and never forwards it -----------------------
const walk = (heads) => {
  let lastHeld = null, stuck = 0;
  return heads.map((held) => {
    const r = rc.resumeProgress({ held, lastHeld, stuck });
    lastHeld = r.lastHeld; stuck = r.stuck;
    return r.action;
  });
};

test('resumeProgress: the same held three times gives resume, resume, stop', () => {
  assert.deepEqual(walk([400, 400, 400]), ['resume', 'resume', 'stop']);
  assert.deepEqual({ ...rc.resumeProgress({ held: 400, lastHeld: null, stuck: 0 }) }, { action: 'resume', lastHeld: 400, stuck: 1 });
});

test('resumeProgress: held that grows never stops and resets the count', () => {
  assert.deepEqual(walk([400, 700, 700, 900, 900, 1200]), ['resume', 'resume', 'resume', 'resume', 'resume', 'resume']);
  assert.deepEqual({ ...rc.resumeProgress({ held: 700, lastHeld: 400, stuck: 2 }) }, { action: 'resume', lastHeld: 700, stuck: 0 });
});

test('resumeProgress: after stop, the Resume-now reset allows resume again', () => {
  assert.equal(rc.resumeProgress({ held: 400, lastHeld: 400, stuck: 2 }).action, 'stop');
  // Resume now sets stuck 0 and lastHeld null
  assert.equal(rc.resumeProgress({ held: 400, lastHeld: null, stuck: 0 }).action, 'resume');
});

test('the stuck counter leaves keep-waiting, ask-again, unknown and silent alone', () => {
  const ex = (head) => rc.answerExpiry({ settled: false, head, size: 1000, scanSince: null, failingSince: null, attempt: 0, now: 5 });
  assert.equal(ex({ status: 200, state: 'scanning', held: 400 }).action, 'keep-waiting');
  assert.equal(ex({ status: 200, state: 'saved', held: 1000 }).action, 'ask-again');
  assert.equal(ex({ status: 200, state: 'open', held: 1000 }).action, 'ask-again');
  assert.equal(ex({ status: 404 }).action, 'unknown');
  assert.equal(ex({ networkError: true }).action, 'silent');
  assert.equal(ex({ status: 200, state: 'open', held: 400 }).action, 'resume');
});

test('stuckStopView: warning style, exact text and button, not an error', () => {
  const v = rc.stuckStopView();
  assert.deepEqual({ ...v }, { cls: 'maybe', text: 'the server is not receiving this upload, a proxy may be holding it', button: 'Resume now' });
  assert.notEqual(v.cls, 'err');
});
