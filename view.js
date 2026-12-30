// What a quick look can show: which names get a preview, and what their first
// bytes may be shown as. Pure, so it can be tested alone.
import path from 'node:path';

export const VIEW_MAX = 1048576;
export const NO_PREVIEW = 'No preview, download it instead.';

// Markup and SVG count as text: they are shown as source, never rendered.
const TEXT_EXTS = new Set(('.log .txt .json .jsonl .ndjson .csv .tsv .conf .cfg .ini .md .markdown .yaml .yml .toml '
  + '.sh .py .js .mjs .cjs .ts .css .sql .ps1 .eml .html .htm .xhtml .shtml .svg .xml .xsl .xslt .xsd .rss .atom .plist').split(' '));
const IMAGE_TYPES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp']]);

export function viewKind(name) {
  const ext = path.extname(name).toLowerCase();
  if (TEXT_EXTS.has(ext)) return { kind: 'text' };
  const type = IMAGE_TYPES.get(ext);
  return type ? { kind: 'image', type } : null;
}

// A name is only a claim, so an image must also start like one. `head` is up
// to the first 12 bytes.
const has = (head, at, sig) => head.toString('latin1', at, at + sig.length) === sig;
const SIGNATURES = new Map([
  ['image/png', (h) => has(h, 0, '\x89PNG\r\n\x1a\n')],
  ['image/jpeg', (h) => has(h, 0, '\xff\xd8\xff')],
  ['image/gif', (h) => has(h, 0, 'GIF87a') || has(h, 0, 'GIF89a')],
  ['image/webp', (h) => has(h, 0, 'RIFF') && has(h, 8, 'WEBP')],
]);
export const imageMatches = (type, head) => SIGNATURES.get(type)?.(head) ?? false;

// Tab, LF, FF, CR and ESC are ordinary in logs and terminal captures.
const isControl = (b) => b === 0x7f || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d && b !== 0x1b);
const REPLACEMENT = Buffer.from('\ufffd');

// The text to show for `buf`, at most VIEW_MAX bytes from the start of a file,
// or null for no preview. `invalid` says some bytes were not UTF-8.
// - Binary, so null: any NUL byte, or more than 16 other control bytes
//   (0x01-0x1F and 0x7F, except tab, LF, FF, CR and ESC).
// - When `truncated`, a character cut off at the end is dropped. Otherwise an
//   incomplete tail is invalid and shows as U+FFFD.
// - A U+FFFD that was already in the file is not a replacement.
// - More than one character in four replaced: null.
export function previewText(buf, truncated) {
  let controls = 0;
  for (const b of buf) {
    if (b === 0 || (isControl(b) && ++controls > 16)) return null;
  }
  // A stream decode holds back an incomplete last character.
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf, { stream: truncated });
  let chars = 0, replaced = 0;
  for (const c of text) {
    chars++;
    if (c === '\ufffd') replaced++;
  }
  for (let i = buf.indexOf(REPLACEMENT); i !== -1; i = buf.indexOf(REPLACEMENT, i + REPLACEMENT.length)) replaced--;
  return replaced * 4 > chars ? null : { text, invalid: replaced > 0 };
}
