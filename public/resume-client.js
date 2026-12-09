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

// Some failures are final for the moment but not for the upload: a full disk
// keeps what arrived, so Retry should carry on with the same id (ask what the
// server holds, send the rest) instead of starting a new upload from 0.
function retryContinues({ status }) {
  return status === 507;
}

// What the browser believes about the bytes of an upload once a person presses
// Retry after a full disk: the server drained the body, so nothing says the file
// went through. Start from what HEAD reports, and allow one restart again.
function retryReset() {
  return { allSent: false, loaded: 0, held: 0, restarted: false };
}

// True when every byte is known to have been sent (so a missing upload most
// likely finished and only the answer was lost).
function allBytesSent({ started, allSent, held, loaded, size }) {
  return started && (allSent || held + loaded >= size);
}

// After a 409 mismatch the browser asks again how much the server holds. Carry
// on from there once, if it really is a different amount; otherwise start over.
function onMismatch({ heldBefore, headStatus, headHeld, alreadyRetried }) {
  return headStatus === 200 && headHeld !== heldBefore && !alreadyRetried ? 'continue' : 'restart';
}

// The server says it has no such upload. If every byte already went, it most
// likely finished and the answer was lost: never send the file again by
// itself. Otherwise start over, but only once in a row (until bytes flow
// again), so a server that keeps forgetting cannot make a loop.
function onUnknown({ allBytesSent, restartedAlready }) {
  if (allBytesSent) return 'check';
  return restartedAlready ? 'stop' : 'restart';
}

// A PUT counts as a resume when it continues an upload that has started and
// has bytes to send, wherever it picks up (offset 0 after a drop included).
function countsAsResume({ started, bodyBytes }) {
  return started && bodyBytes > 0;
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

// How long to wait for the server's answer once the last byte is sent, and for
// a request that sends no body at all (it only asks for the result). Past it
// the request is aborted and asked again; the server finalises idempotently.
const RESPONSE_WAIT_MS = 60 * 1000;

// Milliseconds to wait for an answer right now, or null when no watch is due:
// while body bytes are still going out the stall watch covers the silence.
function responseWaitMs({ bodyBytes, uploadDone }) {
  return bodyBytes <= 0 || uploadDone ? RESPONSE_WAIT_MS : null;
}

// One response watch per request. arm() starts the clock (re-arming replaces
// it); answer() cancels it, so a late expiry can never abort a good answer.
function makeResponseWatch(setT, clearT) {
  let timer = null;
  return {
    arm(ms, onExpire) {
      if (ms === null) return;
      clearT(timer);
      timer = setT(() => { timer = null; onExpire(); }, ms);
    },
    answer() { clearT(timer); timer = null; },
    pending() { return timer !== null; },
  };
}

// True once a connection has been failing for longer than the retry window.
function retryWindowOver({ failingSince, now }) {
  return failingSince !== null && now - failingSince > RETRY_GIVE_UP_MS;
}

// Class for a card that stopped. 'check' (every byte went, the answer was
// lost, the file may well be saved) and 'scan' (the scan outlasted our patience,
// the file may well be saved) are warnings; everything else is an error.
function stopClass(kind) {
  return kind === 'check' || kind === 'scan' ? 'maybe' : 'err';
}

// A scan that runs on is not a failing connection and has its own clock. Past
// this long we stop waiting, without calling it a failure.
const SCAN_GIVE_UP_MS = 30 * 60 * 1000;

// True once the server has been scanning for longer than we will wait.
function scanWaitOver({ scanSince, now }) {
  return scanSince !== null && now - scanSince > SCAN_GIVE_UP_MS;
}

// The card for a scan we stopped waiting on: a warning, not an error.
function scanStopView() {
  return { cls: stopClass('scan'), text: 'scan is taking too long, check the file list', button: 'Check again' };
}

// The 60 s answer watch ran out; the page has asked the server with HEAD. What
// now?
//   keep-waiting  the server says it is scanning: leave the request alone, show
//                 a neutral note, re-arm the watch
//   ask-again     the result is stored, or every byte is held and nothing is
//                 finalising: abort and send the empty PUT at offset = size
//   resume        HEAD says bytes are missing although we thought all went (a
//                 proxy still holds them): abort and take the normal resume
//                 path (HEAD, then send from what the server holds)
//   unknown       404: go through unknownUpload()
//   silent        HEAD failed, timed out or was 5xx: the amber "no answer from
//                 the server" retry path
function onAnswerTimeout({ headStatus, state, held, size, networkError }) {
  if (networkError || typeof headStatus !== 'number' || headStatus >= 500) return 'silent';
  if (headStatus === 404) return 'unknown';
  if (headStatus !== 200) return 'silent';
  if (state === 'scanning') return 'keep-waiting';
  if (state === 'saved') return 'ask-again';
  if (typeof held === 'number' && held >= size) return 'ask-again';
  if (typeof held === 'number') return 'resume';
  return 'silent';
}

// What the page does when the answer watch expires and HEAD has (or has not)
// come back. `settled` means the request itself already answered or failed, so
// the HEAD result is stale. A HEAD 200 that says scanning proves the link works,
// so it also clears the failure clock; the scan has its own clock (scanSince).
// Returns { action, scanSince, failingSince, attempt }; action is ignore,
// keep-waiting, too-long, ask-again, resume, unknown or silent.
function answerExpiry({ settled, head, size, scanSince, failingSince, attempt, now }) {
  const same = { scanSince, failingSince, attempt };
  if (settled) return { action: 'ignore', ...same };
  const v = onAnswerTimeout({ headStatus: head.status, state: head.state, held: head.held, size, networkError: head.networkError });
  if (v !== 'keep-waiting') return { action: v, ...same };
  const since = scanSince === null ? now : scanSince;
  return { action: scanWaitOver({ scanSince: since, now }) ? 'too-long' : 'keep-waiting', scanSince: since, failingSince: null, attempt: 0 };
}

// The card after automatic retries are over: still the red error look.
function gaveUpView(label) {
  return { cls: stopClass(), text: label + ' \u00b7 gave up retrying' };
}

// A resume that finds the server holding no more than the last one did is
// stuck: a proxy may have taken the body and never passed it on. Only a HEAD
// showing more held bytes counts as progress; bytes leaving the browser prove
// nothing behind such a proxy. The third stuck resume in a row stops.
const STUCK_RESUMES_LIMIT = 3;
function resumeProgress({ held, lastHeld, stuck }) {
  const next = lastHeld === null || held <= lastHeld ? stuck + 1 : 0;
  return { action: next >= STUCK_RESUMES_LIMIT ? 'stop' : 'resume', lastHeld: held, stuck: next };
}

// The card for an upload the server is not receiving: a warning, not an error.
function stuckStopView() {
  return { cls: 'maybe', text: 'the server is not receiving this upload, a proxy may be holding it', button: 'Resume now' };
}
