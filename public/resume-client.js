// Pure helpers for resuming an upload after a dropped connection. No DOM, no
// network: index.html does the talking, these only decide.

// 16 random bytes as 32 lowercase hex characters. The caller passes
// crypto.getRandomValues so this stays testable.
function newUploadId(getRandomValues) {
  const bytes = getRandomValues(new Uint8Array(16));
  let id = '';
  for (let i = 0; i < 16; i++) id += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return id;
}

// How long to wait before the next try: 2, 4, 8, 16, 32 s, then 60 s, with up
// to 10% added so a roomful of browsers does not come back in the same second.
function backoffDelay(attempt, rand) {
  const steps = [2000, 4000, 8000, 16000, 32000];
  const base = attempt < steps.length ? steps[attempt] : 60000;
  return Math.floor(base + base * 0.1 * rand());
}

// Stop retrying by itself after this long without a working connection.
const RETRY_GIVE_UP_MS = 30 * 60 * 1000;

// What to do about a failed request:
//   retry    try again by itself (network fault, stall, server-side hiccup)
//   mismatch the server holds a different amount than we thought
//   unknown  the server has no such upload
//   verdict  the scanner's answer; retrying the same bytes cannot change it
//   fatal    show it and stop
function classifyFailure({ status, error, networkError, stalled }) {
  if (networkError || stalled) return 'retry';
  if (status === 409 && error === 'resume mismatch') return 'mismatch';
  if (status === 404 && error === 'unknown upload') return 'unknown';
  if (status === 422 || (status === 502 && error === 'scan failed')) return 'verdict';
  if (status === 507) return 'fatal';   // disk full: say so, let the person decide
  if (status >= 500) return 'retry';
  return 'fatal';
}

// After a 409 mismatch the browser asks again how much the server holds. Carry
// on from there once, if it really is a different amount; otherwise start over.
function onMismatch({ heldBefore, headStatus, headHeld, alreadyRetried }) {
  return headStatus === 200 && headHeld !== heldBefore && !alreadyRetried ? 'continue' : 'restart';
}

function resumedText(n) {
  if (!n) return '';
  if (n === 1) return 'resumed once';
  if (n === 2) return 'resumed twice';
  return 'resumed ' + n + ' times';
}

// A request with an empty body fires no upload progress events, and the server
// may hold it for as long as a scan takes, so silence there is not a stall.
function shouldWatchStall(bodyBytes) {
  return bodyBytes > 0;
}
