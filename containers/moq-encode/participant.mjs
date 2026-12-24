// participant.mjs — per-participant encode+publish pipelines (#314 Slice: moq-encode container).
//
// One participant (uid) gets up to two independent pipelines, spawned LAZILY on first write of that kind:
//   AUDIO: raw PCM (s16le/48k/stereo) -> ffmpeg (libopus) -> RTP loopback -> rtp.mjs strips the RTP
//          header -> each Opus packet framed [u32BE len][body] onto `node moq-strand.mjs pub <ns> a-<uid>`.
//   VIDEO: raw MJPEG -> ffmpeg (libvpx, VP8) -> IVF on stdout -> ivf.mjs parses frame boundaries -> each
//          VP8 frame framed [u32BE len][body] onto `node moq-strand.mjs pub <ns> v-<uid>`.
// The `[u32BE len][body]` framing on the strand's stdin is moq-strand.mjs's OWN input contract (its
// `makeFramer`/`runPublisher` read exactly this shape and wrap each body as one MoQ object) — see the
// vendored moq-strand.mjs in this directory.
//
// Reuses the waitReady (watch stderr for MOQ_STRAND_READY) / tail (last 6 stderr lines) / drain-then-kill
// teardown idioms proven in containers/moq/server.mjs.
import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeIvfParser } from './ivf.mjs';
import { listenRtp } from './rtp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STRAND = join(HERE, 'moq-strand.mjs');

/** Resolves when the publisher has reported that it is connected. */
const waitReady = (proc, name, ms = 15000) =>
  new Promise((res, rej) => {
    let buf = '';
    const to = setTimeout(() => rej(new Error(`${name} never ready`)), ms);
    to.unref();
    proc.stderr?.on('data', (d) => {
      buf = (buf + d).slice(-8192);
      if (buf.includes('MOQ_STRAND_READY')) {
        clearTimeout(to);
        res();
      }
    });
  });
// The publisher can print its relay token, in an address or an error message, and its output is logged.
// Mask the configured token as written, trimmed and URL-encoded, and any token in an address.
const TOKEN = process.env.WAVE_MOQ_TOKEN ?? '';
const TOKEN_FORMS = [...new Set([TOKEN, TOKEN.trim(), encodeURIComponent(TOKEN)])].filter(Boolean);
const maskToken = (s) => TOKEN_FORMS.reduce((out, form) => out.replaceAll(form, '***'), s);
/** The last lines a child wrote, for the log. */
const tail = (s) => maskToken(s).replace(/\b(access_token|join)=[^\s&"']+/g, '$1=***')
  .trim().split('\n').slice(-6).join(' | ') || '(no stderr)';

// A child that is alive but stops reading must not fill the server's memory. Above this, frames are dropped.
const MAX_QUEUED = 8 * 1024 * 1024;
function writeOrDrop(proc, bytes) {
  if (proc.stdin && proc.stdin.writableLength < MAX_QUEUED) proc.stdin.write(bytes);
}

/** Frame one body onto a moq-strand pub child's stdin: [u32BE len][body] (moq-strand's own stdin contract). */
function writeFramed(strandProc, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer ?? body, body.byteOffset ?? 0, body.byteLength ?? body.length);
  const out = Buffer.allocUnsafe(4 + buf.length);
  out.writeUInt32BE(buf.length, 0);
  buf.copy(out, 4);
  writeOrDrop(strandProc, out);
}

// Loopback RTP ports for the audio pipeline's ffmpeg->rtp.mjs hop, handed out in turn. If one is taken,
// that pipeline fails and its restart gets the next one. Only even ports: ffmpeg sends RTCP to the port above.
const RTP_PORT_BASE = 15000;
const RTP_PORT_SPAN = 10000;
let rtpPortCursor = 0;
function allocRtpPort() {
  const port = RTP_PORT_BASE + (rtpPortCursor % RTP_PORT_SPAN);
  rtpPortCursor += 2;
  return port;
}

// How long a failed pipeline waits before a new frame may start it again, so that a client that keeps
// sending bad media can't make the server start processes in a tight loop.
const RESTART_MS = 2000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Start one publisher and one ffmpeg. Rejects if they can't start. If anything breaks later, both are
 * ended and `onEnd(error)` is called once. No failure in here may reach the process as an unhandled
 * 'error' event: that would end every other participant's stream too.
 */
async function startPipeline(kind, uid, ns, onEnd) {
  const track = `${kind === 'video' ? 'v' : 'a'}-${uid}`;
  const procs = [];
  let sock = null;
  let stopping = false;
  let fail;
  const failed = new Promise((_, rej) => {
    fail = (e) => { if (!stopping) rej(e); };
  });
  const endAll = () => {
    for (const proc of procs) proc.kill('SIGKILL');
    try {
      sock?.close();
    } catch {
      /* already closed */
    }
  };

  const launch = (name, cmd, args, stdout) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', stdout, 'pipe'] });
    procs.push(proc);
    let err = '';
    const broke = (what) => fail(new Error(`${name} ${what} :: stderr: ${tail(err)}`));
    proc.on('error', (e) => broke(e.message));
    proc.on('exit', (code, signal) => broke(`ended (${signal ?? `code ${code}`})`));
    // The pipes are missing when the process had no file handles left. 'error' above reports that case.
    for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe?.on('error', (e) => broke(e.message));
    // Mask the token before cutting, so that no half of it is left. An address may still be incomplete here.
    proc.stderr?.on('data', (d) => { err = maskToken(err + d).slice(-8192); });
    return proc;
  };

  let pub;
  let ff;
  try {
    pub = launch('publisher', 'node', [STRAND, 'pub', ns, track], 'ignore');
    await Promise.race([waitReady(pub, 'publisher'), failed]);
    if (kind === 'video') {
      ff = launch('ffmpeg', 'ffmpeg', [
        '-f', 'mjpeg', '-use_wallclock_as_timestamps', '1', '-i', 'pipe:0',
        '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-g', '30', '-b:v', '1M',
        '-f', 'ivf', 'pipe:1',
      ], 'pipe');
      ff.stdout?.on('data', makeIvfParser((vp8Frame) => writeFramed(pub, vp8Frame)));
    } else {
      const port = allocRtpPort();
      sock = listenRtp(port, (opusPacket) => writeFramed(pub, opusPacket), (e) => fail(e));
      ff = launch('ffmpeg', 'ffmpeg', [
        '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
        '-c:a', 'libopus', '-b:a', '64k', '-application', 'audio', '-frame_duration', '20',
        '-f', 'rtp', `rtp://127.0.0.1:${port}`,
      ], 'ignore');
    }
  } catch (e) {
    failed.catch(() => {});
    endAll();
    throw e;
  }
  failed.catch((e) => {
    endAll();
    onEnd(e);
  });

  return {
    write(payload) {
      writeOrDrop(ff, payload);
    },
    /** Let ffmpeg and then the publisher finish what they hold, then end them. */
    async stop() {
      stopping = true;
      ff.stdin?.end();
      await sleep(300);
      ff.kill();
      pub.stdin?.end();
      await sleep(200);
      endAll();
    },
  };
}

/**
 * The encode+publish pipelines for one participant `uid` in namespace `ns`. Nothing is spawned until the
 * first `writeAudio`/`writeVideo` call for that kind arrives. Returns `{writeAudio, writeVideo, touch, stop}`.
 */
export function spawnParticipant(uid, ns, log) {
  let stopped = false;

  function lane(kind) {
    let pipeline = null; // a promise while starting and running, null when a new frame may start one.
    let retryAt = 0;
    let waiting = 0; // bytes held for a pipeline that is still starting.
    const ended = (e) => {
      pipeline = null;
      retryAt = Date.now() + RESTART_MS;
      log(`${kind} pipeline failed uid=${uid}: ${e?.message ?? e}`);
    };
    return {
      write(payload) {
        if (stopped) return;
        if (!pipeline) {
          if (Date.now() < retryAt) return; // dropped, like any live frame that can't be encoded now.
          pipeline = startPipeline(kind, uid, ns, ended);
          waiting = 0;
          pipeline.catch(ended);
        }
        if (waiting >= MAX_QUEUED) return;
        waiting += payload.length;
        pipeline.then((p) => {
          waiting -= payload.length;
          p.write(payload);
        }, () => {});
      },
      // Waits for a pipeline that is still starting, so that no process is left behind.
      stop: () => pipeline?.then((p) => p.stop(), () => {}),
    };
  }
  const audio = lane('audio');
  const video = lane('video');

  return {
    writeAudio: audio.write,
    writeVideo: video.write,
    touch() {
      /* no-op placeholder: session.mjs owns the idle-timestamp map, this exists so callers can treat
       * every participant handle uniformly even before either pipeline has spawned. */
    },
    async stop() {
      stopped = true;
      await Promise.allSettled([audio.stop(), video.stop()]);
    },
  };
}
