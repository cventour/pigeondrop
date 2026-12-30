// The Quick look panel. Plain script, no module: the page loads it with a
// script tag, and the tests run it in a vm with a stand-in DOM. File content,
// names and errors come from strangers, so they only ever go in as text.

const QL_BLOCK = 500;
const QL_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const QL_NO_PREVIEW = 'No preview, download it instead.';

// What the meta line calls a file it cannot show.
function quickKind(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : 'file';
}

// A final line break ends the last line; it does not start another.
function quickLines(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// In blocks, so CSS can skip the ones off screen and a long file stays quick.
function drawLines(box, lines) {
  box.style.setProperty('--digits', String(lines.length).length);
  const pre = (cls, text) => {
    const el = document.createElement('pre');
    el.className = cls; el.textContent = text;
    return el;
  };
  const blocks = [];
  for (let at = 0; at < lines.length; at += QL_BLOCK) {
    const part = lines.slice(at, at + QL_BLOCK);
    const block = document.createElement('div');
    block.className = 'ql-block';
    block.style.setProperty('--n', part.length);
    const num = pre('ql-num', part.map((_, i) => at + i + 1).join('\n'));
    num.setAttribute('aria-hidden', 'true');
    // The closing break gives a blank last line its height.
    block.append(num, pre('ql-text', part.join('\n') + '\n'));
    blocks.push(block);
  }
  box.replaceChildren(...blocks);
}

// The caller adds the icon.
function quickLookButton(it, on, open) {
  if (!on || it.dir) return null;
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.a = 'ql';
  b.setAttribute('aria-label', 'Quick look');
  b.onclick = () => open();
  return b;
}

// Throws when the copy is blocked.
async function copyToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  // Plain http on a LAN address is not a secure context, so there is no
  // clipboard API; fall back to copying from a throwaway textarea.
  const had = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
  document.body.append(ta); ta.select();
  try {
    if (!document.execCommand('copy')) throw new Error('copy blocked');
  } finally {
    ta.remove();
    had?.focus?.();   // selecting the textarea took it
  }
}

// els: { panel, name, meta, note, box, dl, copy, close, said }. The page wires
// dl, since only it knows the download URL.
function makeQuickLook({ els, url, size, changed, focusRow }) {
  // Every open and close takes a new token; whatever an older one still has
  // on the way is ignored.
  let token = 0, path = null, request = null, text = null, objectUrl = null, timer;

  const say = (msg) => { clearTimeout(timer); els.said.textContent = msg; };
  const revoke = () => { if (objectUrl) URL.revokeObjectURL(objectUrl); objectUrl = null; };
  const release = () => {
    request?.abort();
    els.box.replaceChildren();
    revoke();
    text = null;
    els.copy.disabled = true;
    say('');
  };
  const fill = (meta, note) => { els.meta.textContent = meta; els.note.textContent = note; };
  // The panel was focused while still small, so bring what it grew into on screen.
  const show = (meta, note = '') => { fill(meta, note); els.panel.scrollIntoView({ block: 'nearest' }); };
  // The box keeps the last file's offset, and only takes a new one once it has content.
  const rewind = () => { els.box.scrollTop = 0; els.box.scrollLeft = 0; };

  const noPreview = (name, bytes) => show(`${quickKind(name)} · ${size(bytes)}`, QL_NO_PREVIEW);

  function showText(body, headers, bytes) {
    text = body;
    const lines = quickLines(body);
    drawLines(els.box, lines);
    rewind();
    const cut = headers.get('x-preview-truncated') === 'true';
    const notes = [];
    if (cut) notes.push('Only the first 1 MB is shown. Download gets the full file.');
    if (headers.get('x-preview-invalid-utf8') === 'true') notes.push('Some characters are not valid UTF-8 and show as \ufffd.');
    const count = lines.length === 1 ? '1 line' : lines.length + ' lines';
    show(`text · ${size(bytes)} · ${count} · ${cut ? 'first 1 MB shown' : 'shown in full'}`, notes.join(' '));
    els.copy.disabled = false;
  }

  function showImage(blob, name, bytes, t) {
    objectUrl = URL.createObjectURL(blob);
    const img = document.createElement('img');
    img.alt = name;
    img.onload = () => {
      if (t !== token) return;
      rewind();
      show(`image · ${size(bytes)} · shown in full`);
    };
    img.onerror = () => {
      if (t !== token) return;
      img.remove();
      revoke();
      noPreview(name, bytes);
    };
    img.src = objectUrl;
    els.box.append(img);
    rewind();
  }

  async function open(full, name, bytes) {
    const t = ++token;
    release();
    request = new AbortController();
    const was = path;
    path = full;
    els.panel.hidden = false;
    els.name.textContent = name;
    fill('Loading...', '');
    els.panel.focus();
    if (was !== full) changed(full);

    try {
      const res = await fetch(url(full), { signal: request.signal, cache: 'no-store' });
      if (t !== token) return;
      const type = res.headers.get('content-type') || '';
      const total = Number(res.headers.get('x-file-size') ?? bytes);
      if (res.status === 404) return show('', 'This file is no longer there.');
      if (res.status === 415) return noPreview(name, total);
      if (!res.ok) {
        // A proxy in between may answer with something that is not JSON.
        const why = await res.json().then((j) => j?.error, () => null);
        if (t === token) show('', 'Could not open this file: ' + (why || 'HTTP ' + res.status));
        return;
      }
      if (type.startsWith('text/plain')) {
        // text() drops a byte order mark, so Copy does not paste one.
        const body = await res.text();
        if (t === token) showText(body, res.headers, total);
      } else if (QL_IMAGES.includes(type)) {
        const blob = await res.blob();
        if (t === token) showImage(blob, name, total, t);
      } else noPreview(name, total);
    } catch (e) {
      // Our own abort ends up here too, always with an old token.
      if (t === token) show('', 'Could not open this file: ' + e.message);
    }
  }

  function close(returnFocus = true) {
    if (path === null) return;
    token++;
    release();
    els.panel.hidden = true;
    const was = path;
    path = null;
    changed(null);
    if (returnFocus) focusRow(was);
  }

  els.close.onclick = () => close();
  els.copy.onclick = async () => {
    if (text === null) return;
    const t = token;
    let ok = true;
    try { await copyToClipboard(text); } catch { ok = false; }
    if (t !== token) return;
    say(ok ? 'Copied' : 'Could not copy to the clipboard.');
    if (ok) timer = setTimeout(() => say(''), 2000);
  };

  return { open, close, get path() { return path; } };
}
