// Pure helpers for choosing a folder to upload: which files to send, which to
// leave out and why, and the wording around it. No DOM, no network. They
// mirror the rules in folder.js so the page can preview; the server still
// decides.

const FOLDER_SYSTEM_NAMES = ['thumbs.db', 'desktop.ini', 'ehthumbs.db', '__macosx', '$recycle.bin', 'system volume information'];

// Dot names and the files an operating system leaves behind.
function isHiddenOrSystem(name) {
  return name.startsWith('.') || FOLDER_SYSTEM_NAMES.includes(name.toLowerCase());
}

// null when the server would take this name. Only a segment that is exactly
// "." or ".." is a path trick; "notes..txt" is an ordinary name. A trailing
// 32-hex id is only refused on the file itself, as on the server.
function segmentProblem(seg, isFile) {
  if (seg === '' || seg === '.' || seg === '..' || seg !== seg.trim()) return 'name not allowed';
  if (/[\\/\0]/.test(seg) || /%[0-9a-f]{2}/i.test(seg)) return 'name not allowed';
  if (seg.length > 200) return 'name not allowed';
  if (/\.part(\.json(\.tmp)?)?$/i.test(seg)) return 'name not allowed';
  if (isFile && /\.[0-9a-f]{32}$/i.test(seg)) return 'name not allowed';
  // A folder is held to the filesystem's 255 bytes; a file also needs room
  // for the suffix the server adds while it is still arriving.
  if (new TextEncoder().encode(seg).length + (isFile ? 47 : 0) > 255) return 'name too long';
  return null;
}

// Sorts picked entries into those to upload and those left out.
// entries: { path: 'top/sub/x.txt', size } for files and
// { path: 'top/empty', dir: true, empty: true } for folders with nothing in them.
// The reason labels are this page's own: it says 'name not allowed' where the
// server says 'file name too long' for a file over 200 characters.
// A folder whose own name is the problem is listed once, with how many files
// were under it. Names the server would refuse are left out whatever the
// hidden-files choice is.
function classifyEntries(entries, { leaveOutHidden, maxDepth, maxFiles, baseDepth }) {
  const included = [];
  const leftOut = [];
  const folderRows = new Map();   // 'top/.git/' -> its row in leftOut
  const folders = new Set();
  let totalBytes = 0;
  for (const e of entries) {
    const segs = e.path.split('/');
    const isDir = !!e.dir;
    if (isDir && !e.empty) continue;
    const last = segs.length - 1;
    let bad = -1;
    let reason = null;
    for (let i = 0; i < segs.length; i++) {
      const asFile = !isDir && i === last;
      reason = segmentProblem(segs[i], asFile);
      if (!reason && leaveOutHidden && isHiddenOrSystem(segs[i])) reason = 'hidden or system file';
      if (reason) { bad = i; break; }
    }
    if (bad >= 0 && (isDir || bad < last)) {
      const key = segs.slice(0, bad + 1).join('/') + '/';
      let row = folderRows.get(key);
      if (!row) { row = { path: key, reason }; folderRows.set(key, row); leftOut.push(row); }
      if (!isDir) row.count = (row.count || 0) + 1;
      continue;
    }
    if (bad >= 0) { leftOut.push({ path: e.path, reason }); continue; }
    if (isDir) { leftOut.push({ path: e.path + '/', reason: 'empty folder' }); continue; }
    if (baseDepth + segs.length - 1 > maxDepth) { leftOut.push({ path: e.path, reason: 'too deep' }); continue; }
    included.push(e);
    totalBytes += e.size || 0;
    for (let i = 1; i < segs.length; i++) folders.add(segs.slice(0, i).join('/'));
  }
  return { included, leftOut, counts: { files: included.length, folders: folders.size }, totalBytes, overFiles: included.length > maxFiles };
}

const folderNum = (n) => n.toLocaleString('en-US');
const folderPlural = (n, one, many) => folderNum(n) + ' ' + (n === 1 ? one : many);

// "1,214 files in 12 folders · 1.8 GB · 3 left out"
function panelSummary(result, fmtSize) {
  const { files, folders } = result.counts;
  let text = folderPlural(files, 'file', 'files') + ' in ' + folderPlural(folders, 'folder', 'folders')
    + ' · ' + fmtSize(result.totalBytes);
  if (result.leftOut.length) text += ' · ' + folderNum(result.leftOut.length) + ' left out';
  return text;
}

// One line per left-out item, without the top folder's name, since the panel
// already shows it, and without a leading slash: ".git/ (1,903 files)".
function leftOutText(leftOut) {
  return leftOut.map((x) => {
    const cut = x.path.indexOf('/');
    const shown = cut < 0 ? x.path : x.path.slice(cut + 1);
    const hidden = x.reason === 'hidden or system file';
    if (x.count === undefined) return hidden ? shown : shown + ' (' + x.reason + ')';
    const n = folderPlural(x.count, 'file', 'files');
    return shown + ' (' + n + (hidden ? '' : ', ' + x.reason) + ')';
  });
}

// "top/ · file 87 of 214"
function summaryTitle(top, n, total) {
  return top + '/ · file ' + folderNum(n) + ' of ' + folderNum(total);
}

// "731 MB of 1.8 GB · scanned 86 · blocked 1 · already there, skipped 2 · failed 0"
function summaryLine({ doneBytes, totalBytes, uploaded, blocked, skipped, failed, scanOn }, fmtSize) {
  return fmtSize(doneBytes) + ' of ' + fmtSize(totalBytes)
    + ' · ' + (scanOn ? 'scanned ' : 'uploaded ') + folderNum(uploaded)
    + ' · blocked ' + folderNum(blocked)
    + ' · already there, skipped ' + folderNum(skipped)
    + ' · failed ' + folderNum(failed);
}

// Shown when hidden files went up but the list leaves them out.
function hiddenNote(n) {
  return folderPlural(n, 'hidden file', 'hidden files') + ' uploaded; the list does not show hidden files';
}
