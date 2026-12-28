// wave-srt-egress — the SRT EGRESS server, hosted as a CF Container (egress matrix #73 / #53).
//
// DIRECTION — this is the REVERSE of containers/srt/adapter (which does SRT INGRESS, baseband → MoQ).
// EGRESS is MoQ/file → a native SRT SENDER (caller), and it is the FAVORABLE direction: a sender pushes
// OUT (outbound), and CF Containers reach the net only outbound (containers/moq/README.md) — so unlike
// SRT ingress (which needs the public UDP ingress CF Containers lack), egress is genuinely hostable here.
//
// ARMED (#53) — this server now opens a REAL `srt://` caller session and pushes frames. On an egress
// request it spawns ffmpeg (built --enable-libsrt) to PULL the short-lived signed objectUrl (outbound
// HTTPS GET) and push it to the customer's SRT listener:
//   ffmpeg -re -i <objectUrl> -c copy -f mpegts srt://<host>:<port>?mode=caller&latency=1000000&linger=5
// and returns a REAL receipt: { ok, bytes_sent, packets_dropped, ffmpeg_exit } (200 on exit 0, 502 on a
// failed push or a source that broke off). If the ffmpeg binary is somehow absent (a mis-built image), it
// FAIL-CLOSES to an honest 501 — never a fake success. `-c copy` remuxes when the
// recording codecs already fit MPEG-TS (H.264/AAC); else transcode.
//
// PACING — SRT is a live transport: a receiver drops what arrives too late or too fast. `-re` sends the
// recording in real time, so a push takes as long as the recording. After the last packet, ffmpeg waits
// until the receiver has acknowledged everything (at most `linger` seconds) and then for the receiver's
// latency. Stock ffmpeg does not wait, whatever `linger` says, and loses the end: ffmpeg-srt-close.patch
// fixes that. If the end is not acknowledged in time, the push fails. With linger=0 the end is not checked.
//
// If the receiver or the network stalls for more than about a second, libsrt gives up on late packets and
// goes on. packets_dropped counts those, or is null when the count is unknown. Packets that arrive but that the receiver discards are not counted.
//
// HONESTY: a 200 here means the receiver's SRT acknowledged the end — NOT that anyone watched it. The
// terminal proof (per docs/runbook-srt-egress-arm.md Step 7) is the first frame locking in `ffplay
// srt://…`; this server returns the byte/exit half of that receipt.
//
// SECURITY (validate-untrusted-input-before-sink / ssrf-guard-before-user-supplied-url-fetch): both URLs
// are UNTRUSTED and become ffmpeg I/O sinks. destUrl must be `srt://` to a real non-loopback host;
// objectUrl must be `https://` to a real non-loopback host. Loopback / link-local / unspecified hosts are
// rejected BEFORE ffmpeg is spawned. No R2 creds live here — only the short-lived signed objectUrl pulled.
//
// CONTRACT (per src/egress.ts + contract-rt-to-bridge-egress.md, RECORDED-first):
//   POST { objectUrl, target:"srt", destUrl, org, sessionId }   (canonical dial-OUT field is destUrl; the
//   legacy `srtUrl` is still read as a back-compat alias). The Worker forwards /srt VERBATIM to this
//   container (src/srt.ts → forwardToContainer), so the egress trigger is ANY non-/health path, not only
//   /egress — the body, not the path, carries the descriptor.
import http from 'node:http';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';

const PORT = Number(process.env.PORT ?? 8080);
const SERVICE = 'wave-srt-egress';
const FFMPEG = process.env.FFMPEG_BIN ?? '/usr/local/bin/ffmpeg';
const MAX_BODY = 64 * 1024; // descriptor is tiny JSON; bound it so a request can't buffer unbounded.
const LINGER_SECONDS = 5;
// SRT resends lost packets only within this time. ffmpeg reads it in microseconds.
const LATENCY_US = 1_000_000;
// The ffmpeg options that set the latency of what we send. A caller who uses one has made a choice.
// rcvlatency is not one of them: it only covers data coming back to us.
const LATENCY_OPTIONS = ['latency', 'tsbpddelay', 'peerlatency'];
const MAX_LINGER_SECONDS = 25; // the limit is explained in ffmpeg-srt-close.patch.

/** A positive duration from the environment that setTimeout can hold, else the default. */
function envMs(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 && n <= 0x7fffffff ? n : fallback;
}
// Pushes run in real time, so the total cap must exceed the longest recording. The stall limit is what
// ends a push that stops moving.
const PUSH_TIMEOUT_MS = envMs('SRT_PUSH_TIMEOUT_MS', 6 * 60 * 60 * 1000);
const STALL_TIMEOUT_MS = envMs('SRT_STALL_TIMEOUT_MS', 60 * 1000);

/** Read a bounded JSON object without buffering unboundedly. Returns {} on empty/oversize/invalid/non-object.
 *  Rejects when the client disconnects mid-body; the server's catch handles that. */
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return {};
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** TRUE for loopback / link-local / unspecified hosts a sender must never be pointed at (SSRF guard). */
function isBlockedHost(host) {
  const h = host.toLowerCase();
  return (
    h === '' || h === 'localhost' || h === '0.0.0.0' || h === '::1' || h === '[::1]' ||
    h.startsWith('127.') || h.startsWith('169.254.')
  );
}

const UNSAFE_CHARS = /[\s\u0000-\u001f\u007f]/;

/** ffmpeg decodes option names, so an encoded "linger" would escape the check below. No real name needs it. */
function hasEncodedOptionName(url) {
  const q = url.indexOf('?');
  return q !== -1 && url.slice(q + 1).split('&').some((p) => p.split('=')[0].includes('%'));
}

/** Every value of one option in an srt:// URL, read as ffmpeg reads the query. */
function optionValues(url, name) {
  const q = url.indexOf('?');
  if (q === -1) return [];
  return url.slice(q + 1).split('&').filter((p) => p === name || p.startsWith(`${name}=`)).map((p) => p.slice(name.length + 1));
}

/** Validate the untrusted dial-OUT SRT URL. SRT URLs aren't WHATWG-"special", so parse the authority via
 *  an http shadow (scheme swapped for parsing only; the returned value keeps `srt:`). */
function validateDest(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false, reason: 'destUrl is required' };
  const colon = raw.indexOf(':');
  if (colon <= 0) return { ok: false, reason: 'destUrl must be an absolute URL with a scheme' };
  if (raw.slice(0, colon + 3).toLowerCase() !== 'srt://')
    return { ok: false, reason: 'destUrl must start with srt:// (e.g. srt://host:9000?mode=caller)' };
  if (UNSAFE_CHARS.test(raw)) return { ok: false, reason: 'destUrl must not contain spaces or control characters' };
  if (hasEncodedOptionName(raw)) return { ok: false, reason: 'destUrl option names must not be percent-encoded' };
  const linger = optionValues(raw, 'linger');
  if (linger.length > 1 || (linger.length === 1 && !(/^\d{1,2}$/.test(linger[0]) && Number(linger[0]) <= MAX_LINGER_SECONDS)))
    return { ok: false, reason: `destUrl may set linger once, as whole seconds from 0 to ${MAX_LINGER_SECONDS}` };
  let host, port;
  try {
    const shadow = new URL(`http:${raw.slice(colon + 1)}`);
    host = shadow.hostname;
    port = shadow.port;
  } catch {
    return { ok: false, reason: 'destUrl is not a parseable URL' };
  }
  if (isBlockedHost(host)) return { ok: false, reason: 'destUrl host is not allowed (loopback/link-local rejected)' };
  if (port !== '' && (Number(port) < 1 || Number(port) > 65535)) return { ok: false, reason: 'destUrl port out of range' };
  return { ok: true, destUrl: raw };
}

/** Validate the untrusted source object URL — must be a real-host HTTPS signed GET (the R2 object). */
function validateObjectUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false, reason: 'objectUrl is required' };
  if (!/^https:\/\//i.test(raw)) return { ok: false, reason: 'objectUrl must start with https://' };
  if (UNSAFE_CHARS.test(raw)) return { ok: false, reason: 'objectUrl must not contain spaces or control characters' };
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'objectUrl is not a parseable URL' };
  }
  if (u.protocol !== 'https:') return { ok: false, reason: 'objectUrl scheme must be https:' };
  if (isBlockedHost(u.hostname)) return { ok: false, reason: 'objectUrl host is not allowed (loopback/link-local rejected)' };
  return { ok: true, objectUrl: raw };
}

let ffmpegReady = false; // probed once at startup; gates armed-vs-scaffold honesty.

/** Add `linger` and `latency` to an already validated srt:// URL, each unless the caller chose a value. */
function withDefaults(destUrl) {
  const add = [];
  if (!LATENCY_OPTIONS.some((name) => optionValues(destUrl, name).length > 0)) add.push(`latency=${LATENCY_US}`);
  if (optionValues(destUrl, 'linger').length === 0) add.push(`linger=${LINGER_SECONDS}`);
  if (add.length === 0) return destUrl;
  const joint = !destUrl.includes('?') ? '?' : /[?&]$/.test(destUrl) ? '' : '&';
  return `${destUrl}${joint}${add.join('&')}`;
}

/** ffmpeg's own text can repeat the signed source URL, the SRT passphrase or any option value, in forms no
 *  filter catches reliably. The caller gets one of these fixed reasons and never the text. */
function failureReason(stderr) {
  if (/Server returned 4\d\d|Server returned 4XX/i.test(stderr)) return 'the source refused the request (HTTP 4xx)';
  if (/Server returned 5\d\d|Server returned 5XX/i.test(stderr)) return 'the source failed (HTTP 5xx)';
  if (/Error opening input/i.test(stderr)) return 'the source could not be opened';
  if (/Error opening output/i.test(stderr)) return 'the SRT destination could not be opened';
  if (/did not acknowledge the last packets/i.test(stderr)) return 'the receiver did not confirm the end of the recording';
  if (/connection ended before the peer acknowledged/i.test(stderr)) return 'the connection to the receiver ended early';
  return 'the push failed before it finished';
}

/** ffmpeg logs a source that breaks off midway, but usually still exits 0. */
const SOURCE_BROKE = /partial file|Error during demuxing/i;

/** How many packets libsrt gave up on because they were too late, from the lines our ffmpeg patch logs.
 *  null when that is not known, as after a push that failed or a receiver that already left. */
function droppedPackets(stderr, code) {
  const m = /Gave up on (\d+) late packets/.exec(stderr);
  if (m) return Number(m[1]);
  return code === 0 && !/Late packets could not be counted/.test(stderr) ? 0 : null;
}

/** How long a push may go without new bytes. ffmpeg is silent while it lingers, so that wait is added. The
 *  wait for the receiver's latency is not. It is normally at most 30 s plus the time the connection took, and
 *  longer when the end was resent (see README.md), so keep SRT_STALL_TIMEOUT_MS above it.
 *  A gap in the recording's timestamps also sends nothing, so a longer gap than this ends the push. */
function stallLimitMs(dest) {
  return STALL_TIMEOUT_MS + Number(optionValues(dest, 'linger')[0]) * 1000;
}

/** Spawn ffmpeg to pull objectUrl and push to destUrl as MPEG-TS over SRT caller. Resolves a receipt.
 *  Never throws; a failed push resolves { ok:false }. bytes_sent is parsed from ffmpeg's progress feed. */
function pushSrt(objectUrl, destUrl, res) {
  return new Promise((resolve) => {
    const dest = withDefaults(destUrl);
    const stallMs = stallLimitMs(dest);
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-re',                   // real-time pacing; see PACING above.
      '-i', objectUrl,
      '-c', 'copy',            // remux-only: H.264/AAC recordings pass straight into MPEG-TS (no re-encode).
      '-f', 'mpegts',
      '-progress', 'pipe:1',   // machine-readable progress on stdout → we read total_size for bytes_sent.
      dest,
    ];
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let bytesSent = 0;
    let stderr = '';
    let stopped = '';
    let sourceBroke = false;
    const stop = (reason) => { stopped = reason; child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop('push exceeded the total time limit'), PUSH_TIMEOUT_MS);
    const onStall = () => stop('push made no progress within the stall limit');
    let stallTimer = setTimeout(onStall, stallMs);
    // Without this a retry after a dropped request would send the recording twice.
    const onClientGone = () => stop('the client disconnected');
    res.once('close', onClientGone);
    if (res.destroyed) onClientGone();
    const clearTimers = () => { clearTimeout(timer); clearTimeout(stallTimer); res.off('close', onClientGone); };

    child.stdout.on('data', (b) => {
      const m = String(b).match(/total_size=(\d+)/g);
      const total = m ? Number(m[m.length - 1].split('=')[1]) : 0;
      if (total > bytesSent) { // only new bytes count as progress; ffmpeg reports even while blocked.
        bytesSent = total;
        clearTimeout(stallTimer);
        stallTimer = setTimeout(onStall, stallMs);
      }
    });
    child.stderr.on('data', (b) => {
      stderr += String(b);
      sourceBroke ||= SOURCE_BROKE.test(stderr);
      if (stderr.length > 8192) stderr = stderr.slice(-8192); // keep only the tail; bound memory.
    });
    child.on('error', () => {
      clearTimers();
      resolve({ ok: false, code: -1, bytesSent, dropped: null, reason: 'the sender could not be started' });
    });
    child.on('close', (code) => {
      clearTimers();
      const reason = stopped || (sourceBroke ? 'the source ended before the recording was complete' : failureReason(stderr));
      resolve({ ok: code === 0 && !sourceBroke, code, bytesSent, dropped: droppedPackets(stderr, code), reason });
    });
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://container');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    // stage reflects REALITY: "armed" once the ffmpeg sender is present; "scaffold" if mis-built.
    res.end(JSON.stringify({ ok: true, service: SERVICE, protocol: 'srt', direction: 'egress', stage: ffmpegReady ? 'armed' : 'scaffold' }));
    return;
  }
  // The Worker forwards /srt VERBATIM here, so any non-/health request is an egress push. Only POST carries
  // a descriptor body; reject other verbs cheaply.
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
    res.end(JSON.stringify({ ok: false, error: 'METHOD_NOT_ALLOWED', service: SERVICE, allow: 'POST' }));
    return;
  }

  // FAIL-CLOSED: if the sender binary is missing (mis-built image), return the honest 501 — never fake it.
  if (!ffmpegReady) {
    res.writeHead(501, { 'content-type': 'application/json', 'retry-after': '86400', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      ok: false, error: 'SRT_EGRESS_NOT_IMPLEMENTED', service: SERVICE, protocol: 'srt', direction: 'egress',
      status: 'not_implemented', live: false, metered: false,
      blockers: ['ffmpeg --enable-libsrt sender binary missing from the image (rebuild containers/srt/egress)'],
    }));
    return;
  }

  const d = await readJson(req);
  // Canonical dial-OUT field is destUrl (#134); accept legacy srtUrl as a back-compat alias.
  const rawDest = typeof d.destUrl === 'string' ? d.destUrl : typeof d.srtUrl === 'string' ? d.srtUrl : undefined;
  const dv = validateDest(rawDest);
  const ov = validateObjectUrl(d.objectUrl);
  if (!dv.ok || !ov.ok) {
    res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      ok: false, error: 'EGRESS_BAD_REQUEST', service: SERVICE, protocol: 'srt', direction: 'egress',
      reason: !ov.ok ? ov.reason : dv.reason,
      received: { target: typeof d.target === 'string' ? d.target : null, has_object_url: typeof d.objectUrl === 'string', has_dest_url: typeof rawDest === 'string' },
    }));
    return;
  }

  const r = await pushSrt(ov.objectUrl, dv.destUrl, res);
  if (res.destroyed) return; // nobody is left to answer.
  const status = r.ok ? 200 : 502;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({
    ok: r.ok,
    service: SERVICE,
    protocol: 'srt',
    direction: 'egress',
    live: true,
    transport: 'srt-caller',
    bytes_sent: r.bytesSent,
    packets_dropped: r.dropped,
    ffmpeg_exit: r.code,
    // Echo ONLY presence flags, never the signed URL itself (no secret/URL leak into logs/responses).
    received: { target: typeof d.target === 'string' ? d.target : 'srt', has_object_url: true, has_dest_url: true },
    ...(r.ok ? {} : { error: 'SRT_EGRESS_PUSH_FAILED', detail: r.reason }),
  }));
}

// One broken request must never end the process: other pushes run in it, some for hours.
const server = http.createServer((req, res) => {
  handle(req, res).catch(() => {
    if (res.destroyed) return; // the client left, so nobody is waiting for an answer.
    if (res.headersSent) { res.end(); return; }
    res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'INTERNAL_ERROR', service: SERVICE }));
  });
});

// Probe the sender once at startup so /health and the egress gate tell the truth about what this image can do.
access(FFMPEG, constants.X_OK)
  .then(() => { ffmpegReady = true; })
  .catch(() => { ffmpegReady = false; })
  .finally(() => {
    server.listen(PORT, () => {
      process.stdout.write(JSON.stringify({ service: SERVICE, listen: PORT, direction: 'egress', stage: ffmpegReady ? 'armed' : 'scaffold' }) + '\n');
    });
  });
