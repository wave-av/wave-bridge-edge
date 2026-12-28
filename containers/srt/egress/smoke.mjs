// Smoke test for server.mjs: push real clips over SRT and count the video frames and audio packets that the
// receiver got. Every one must arrive. A loss at the end is mostly audio, so counting video is not enough.
// Runs inside the egress image and publishes no ports. From the repository root:
//
//   docker build -t wave-srt-egress:smoke containers/srt/egress
//   docker run --rm --user 0 -v "$PWD/containers/srt/egress:/t:ro" --entrypoint bash wave-srt-egress:smoke /t/smoke.sh
import https from 'node:https';
import net from 'node:net';
import dgram from 'node:dgram';
import os from 'node:os';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const server = process.argv[2] ?? '/t/server.mjs';
const dir = process.env.SMOKE_DIR ?? '/tmp/smoke';
const ip = Object.values(os.networkInterfaces()).flat().find((i) => !i.internal && i.family === 'IPv4').address;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const LATENCY = 'latency=200000'; // ffmpeg reads this in microseconds.
const SECRET = 'signed-link-secret';
let failed = 0;
const check = (name, ok, info) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${info}`); };

const packets = (file, stream) => Number(spawnSync('ffprobe', ['-v', 'error', '-count_packets', '-select_streams', stream, '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout.trim().split('\n')[0]);

for (const [name, frames] of [['short', 200], ['long', 750]]) {
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-shortest',
    '-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-g', '25', '-movflags', '+faststart', `${dir}/${name}.mp4`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
}

// Where /cut.mp4 breaks off: at the start of a video packet about halfway. ffmpeg exits 0 for that.
const cutAt = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pos', '-of', 'csv=p=0', `${dir}/short.mp4`], { encoding: 'utf8' })
  .stdout.trim().split('\n').map((l) => parseInt(l, 10)).sort((a, b) => a - b)[100];

https.createServer({ key: fs.readFileSync(`${dir}/key.pem`), cert: fs.readFileSync(`${dir}/cert.pem`) }, (req, res) => {
  const path = new URL(req.url, 'https://x').pathname;
  if (path === '/hang.mp4') return; // never answers
  if (path === '/cut.mp4') {
    const whole = fs.readFileSync(`${dir}/short.mp4`);
    const from = Number(/bytes=(\d+)/.exec(req.headers.range ?? '')?.[1] ?? 0);
    if (from >= cutAt) { res.writeHead(503); res.end(); return; }
    res.writeHead(206, { 'accept-ranges': 'bytes', 'content-length': whole.length - from, 'content-range': `bytes ${from}-${whole.length - 1}/${whole.length}` });
    res.write(whole.subarray(from, cutAt), () => setTimeout(() => res.destroy(), 200));
    return;
  }
  const file = dir + path;
  if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  const size = fs.statSync(file).size;
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
  const start = m ? Number(m[1]) : 0;
  const end = m && m[2] ? Number(m[2]) : size - 1;
  res.writeHead(m ? 206 : 200, { 'accept-ranges': 'bytes', 'content-length': end - start + 1, ...(m ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
  fs.createReadStream(file, { start, end }).pipe(res);
}).listen(8443);

// The limit must exceed the longest wait at the end: slow setup, latency and a resend on a busy machine.
const STALL_MS = 15000;
const srv = spawn('node', [server], { env: { ...process.env, PORT: '8080', SRT_STALL_TIMEOUT_MS: String(STALL_MS) }, stdio: 'ignore' });
// The server under test runs beside this script and speaks plain HTTP. These requests never leave the container.
// nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request
const egress = (init) => fetch('http://127.0.0.1:8080/egress', init);
await wait(1000);

async function push(file, port, extra = '') {
  const res = await egress({
    method: 'POST',
    body: JSON.stringify({ target: 'srt', objectUrl: `https://${ip}:8443/${file}?sig=${SECRET}`, destUrl: `srt://${ip}:${port}${extra}` }),
  });
  return { status: res.status, body: await res.json() };
}

let port = 9000;
const Q = `?mode=caller&${LATENCY}`;
for (const [name, frames, extra] of [
  ['short', 200, Q], ['short', 200, Q], ['short', 200, Q],
  ['short', 200, ''], ['short', 200, `${Q}&linger=9`], ['long', 750, Q],
]) {
  const p = port++;
  const out = `${dir}/out${p}.ts`;
  const rx = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-i', `srt://0.0.0.0:${p}?mode=listener&${LATENCY}`, '-c', 'copy', out], { stdio: 'ignore' });
  const done = new Promise((r) => rx.on('close', r));
  await wait(700);
  const r = await push(`${name}.mp4`, p, extra);
  await Promise.race([done, wait(8000)]);
  rx.kill('SIGKILL');
  const video = packets(out, 'v'), audio = packets(out, 'a'), wantAudio = packets(`${dir}/${name}.mp4`, 'a');
  check(`${name} clip, options "${extra}"`, r.status === 200 && video === frames && wantAudio > 0 && audio === wantAudio && r.body.packets_dropped === 0,
    `http ${r.status}, ${video} of ${frames} frames, ${audio} of ${wantAudio} audio packets, ${r.body.packets_dropped} dropped`);
}

// SRT passes through this relay. With "last" it holds each new data packet until a later one arrives, so that the
// very last one is lost once. "resends" also loses it every time it is resent, and "late" does so for one second.
// A number loses that packet once and delays everything by 50 ms each way. "empties" loses only the empty
// MPEG-TS packets (PID 0x1fff) that ffmpeg sends after the end. "setup" delays only the caller's connection requests, by
// 600 ms each. The number of packets differs from push to push, so counting would not find the last one.
function relay(from, to, lose) {
  const seen = { real: 0, empty: 0, resent: 0 };
  const front = dgram.createSocket('udp4');
  const back = dgram.createSocket('udp4');
  let sender, held, heldAt;
  const later = (send) => { if (typeof lose === 'number') setTimeout(send, 50); else send(); };
  let open = true;
  back.on('message', (m) => later(() => { if (sender && open) front.send(m, sender.port, sender.address); }));
  front.on('message', (m, peer) => {
    sender = peer;
    if (lose === 'setup' && m.length >= 16 && m.readUInt16BE(0) === 0x8000) { // an SRT handshake packet
      setTimeout(() => { if (open) back.send(m, to, ip); }, 600);
      return;
    }
    if (m.length > 16 && !(m[0] & 0x80)) {
      const resent = m[4] & 0x04;
      if (m.length === 16 + 188 && m[17] === 0x1f && m[18] === 0xff) {
        if (!resent) seen.empty++;
        if (lose === 'empties') return;
      } else if (resent) {
        if (held?.readUInt32BE(0) === m.readUInt32BE(0)) { seen.resent++; if (lose === 'resends' || (lose === 'late' && Date.now() - heldAt < 1000)) return; }
      } else {
        seen.real++;
        if (seen.real === lose) { held = m; return; }
        if (['last', 'resends', 'late'].includes(lose)) { if (held) back.send(held, to, ip); held = m; heldAt = Date.now(); seen.resent = 0; return; }
      }
    }
    later(() => { if (open) back.send(m, to, ip); });
  });
  front.on('error', () => {});
  back.on('error', () => {});
  front.bind(from, ip);
  return { seen, close: () => { open = false; front.close(); back.close(); } };
}

// libsrt alone does not resend the very last packet if it is lost.
{
  const wantAudio = packets(`${dir}/short.mp4`, 'a');
  // One picture per second and no sound, each in one packet: the receiver is done with everything else long before the last packet.
  const slow = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=gray:size=320x180:rate=1', '-frames:v', '6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', `${dir}/slow.mp4`], { encoding: 'utf8' });
  if (slow.status !== 0) throw new Error(slow.stderr);
  const run = async (name, ms, lose, extra, good, file = 'short') => {
    const p = port; port += 2;
    const out = `${dir}/last${p}.ts`;
    const rx = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-i', `srt://0.0.0.0:${p}?mode=listener&latency=${ms * 1000}`, '-c', 'copy', out], { stdio: 'ignore' });
    const done = new Promise((r) => rx.on('close', r));
    const via = relay(p + 1, p, lose);
    await wait(700);
    const t = Date.now();
    const r = await push(`${file}.mp4`, p + 1, `?mode=caller&latency=${ms * 1000}${extra}`);
    const x = { ...via.seen, s: (Date.now() - t) / 1000, status: r.status, dropped: r.body.packets_dropped, detail: r.body.detail };
    await Promise.race([done, wait(8000)]);
    rx.kill('SIGKILL');
    via.close();
    x.whole = file === 'slow' ? packets(out, 'v') === 6 : packets(out, 'v') === 200 && packets(out, 'a') === wantAudio;
    check(`${name}, ${ms} ms latency`, good(x),
      `http ${x.status}, ${x.real} real packets, ${x.whole ? 'whole' : 'not whole'}, ${x.dropped} dropped, last packet resent ${x.resent} times, ${x.empty} empty, ${x.s} s, detail ${JSON.stringify(r.body.detail)}`);
    return x.real;
  };
  const fine = (x) => x.status === 200 && x.whole && x.dropped === 0;
  const [, slowPackets] = await Promise.all([
    run('relay without loss', 1000, '', '', fine),
    run('slow silent clip without loss', 1000, '', '&linger=2', fine, 'slow'),
  ]);
  await Promise.all([
    ...[500, 1000, 1500].map((ms) => run('last packet lost', ms, 'last', '', (x) => fine(x) && x.resent > 0)),
    // The end never arrives, so this must not be a success, even with a latency shorter than the wait.
    ...[200, 1000].map((ms) => run('last packet and its resends lost', ms, 'resends', '', (x) => x.status === 502 && !x.whole && x.resent > 0 && /did not confirm/.test(x.detail))),
    // The receiver plays a last packet that comes after its latency only when the empty ones are due.
    run('last packet late', 500, 'late', '&linger=2', (x) => fine(x) && x.resent > 1),
    run('last picture of a slow silent clip lost', 1000, slowPackets, '&linger=2', (x) => fine(x) && x.real === slowPackets && x.resent > 0, 'slow'),
    // The clip takes 8 s. Only lost empty packets are no reason to wait 20 s more.
    run('empty packets lost', 1000, 'empties', '&linger=20', (x) => fine(x) && x.s < 20),
    // The receiver starts its clock when the connection request arrives, so it plays everything later.
    ...[500, 1000].map((ms) => run('slow connection setup', ms, 'setup', '', fine)),
  ]);
}

// Freeze the receiver once it has about five of the eight seconds.
async function freeze(name, extra) {
  const p = port++;
  const out = `${dir}/${name}.ts`;
  fs.rmSync(out, { force: true }); // a file left by an earlier run would trigger the freeze too soon.
  const rx = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-i', `srt://0.0.0.0:${p}?mode=listener&${LATENCY}`, '-c', 'copy', '-flush_packets', '1', out], { stdio: 'ignore' });
  await wait(700);
  const req = push('short.mp4', p, `${Q}${extra}`);
  const enough = fs.statSync(`${dir}/short.mp4`).size * 0.6;
  for (let i = 0; i < 300 && !(fs.existsSync(out) && fs.statSync(out).size > enough); i++) await wait(50);
  rx.kill('SIGSTOP');
  return { rx, req };
}

// A receiver that freezes before the end must not be reported as a success. libsrt may break the connection first.
{
  const { rx, req } = await freeze('frozen', '&linger=2');
  const r = await req;
  rx.kill('SIGKILL');
  check('receiver freezes before the end', r.status === 502 && /did not confirm|ended early/.test(r.body.detail), `http ${r.status}, detail ${JSON.stringify(r.body.detail)}`);
}

// When a receiver stalls and recovers, the sender gives up on late packets. The answer must say so.
{
  const { rx, req } = await freeze('stalled', '');
  await wait(2500);
  rx.kill('SIGCONT');
  const r = await req;
  rx.kill('SIGKILL');
  check('receiver stalls and recovers', r.status === 200 && r.body.packets_dropped > 0, `http ${r.status}, ${r.body.packets_dropped} packets dropped`);
}

// A receiver that leaves early is a broken connection.
{
  const { rx, req } = await freeze('left', '');
  rx.kill('SIGKILL');
  const r = await req;
  check('receiver leaves early', r.status === 502 && /ended early/.test(r.body.detail) && r.body.packets_dropped === null, `http ${r.status}, ${r.body.packets_dropped} packets dropped, detail ${JSON.stringify(r.body.detail)}`);
}

const leaks = (body) => JSON.stringify(body).includes(SECRET);

// A source that breaks off midway must not be reported as a success, although ffmpeg exits 0.
{
  const p = port++;
  const rx = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-i', `srt://0.0.0.0:${p}?mode=listener&${LATENCY}`, '-c', 'copy', `${dir}/cut.ts`], { stdio: 'ignore' });
  await wait(700);
  const r = await push('cut.mp4', p, Q);
  rx.kill('SIGKILL');
  check('source breaks off midway', r.status === 502 && r.body.ffmpeg_exit === 0 && /source ended before/.test(r.body.detail) && !leaks(r.body), `http ${r.status}, ffmpeg exit ${r.body.ffmpeg_exit}, detail ${JSON.stringify(r.body.detail)}`);
}

// A source that never answers ends after the stall limit and the default linger of 5 s.
for (const [name, file, limit] of [['missing source', 'none.mp4', 4000], ['source that never answers', 'hang.mp4', STALL_MS + 7000]]) {
  const t = Date.now();
  const r = await push(file, port++, `${Q}&passphrase=${SECRET}`);
  const ms = Date.now() - t;
  check(name, r.status === 502 && ms < limit && !leaks(r.body), `http ${r.status} after ${ms} ms, detail ${JSON.stringify(r.body.detail)}`);
}

// Requests that must fail without repeating anything secret.
const src = `https://${ip}:8443/short.mp4?sig=${SECRET}`;
const dst = `srt://${ip}:9999${Q}`;
for (const [name, objectUrl, destUrl, want] of [
  ['source without slashes', src.replace('https://', 'https:'), dst, 400],
  ['source with one slash', src.replace('https://', 'https:/'), dst, 400],
  ['space in the source', src.replace('sig=', 'sig=a '), dst, 400],
  ['destination without slashes', src, `${dst.replace('srt://', 'srt:')}&passphrase=${SECRET}`, 400],
  ['space in the passphrase', src, `${dst}&passphrase=a ${SECRET}`, 400],
  ['space in the stream id', src, `${dst}&streamid=a ${SECRET}`, 400],
  ['repeated linger', src, `${dst}&linger=0&linger=5`, 400],
  ['encoded option name', src, `${dst}&linger=5&%6cinger=0`, 400],
  ['linger above 25', src, `${dst}&linger=26`, 400],
  ['linger that is not a number', src, `${dst}&linger=5s`, 400],
  ['invalid option value', src, `${dst}&pbkeylen=${SECRET}`, 502],
  ['invalid transport type', src, `${dst}&transtype=${SECRET}`, 502],
]) {
  const res = await egress({ method: 'POST', body: JSON.stringify({ target: 'srt', objectUrl, destUrl }) });
  const body = await res.json();
  check(name, res.status === want && !leaks(body), `http ${res.status}, ${JSON.stringify(body.detail ?? body.reason)}`);
}

// The sender adds 1,000 ms latency only when the caller sets none. Read the options that ffmpeg really got.
for (const [name, query, want] of [
  ['no options', '', '?latency=1000000&linger=5'],
  ['no latency', '?mode=caller', '?mode=caller&latency=1000000&linger=5'],
  ['only rcvlatency', '?rcvlatency=200000', '?rcvlatency=200000&latency=1000000&linger=5'],
  ...['latency', 'tsbpddelay', 'peerlatency'].map((o) => [`own ${o}`, `?${o}=200000`, `?${o}=200000&linger=5`]),
]) {
  const p = port++;
  const ctl = new AbortController();
  const req = egress({ method: 'POST', signal: ctl.signal, body: JSON.stringify({ target: 'srt', objectUrl: `https://${ip}:8443/hang.mp4`, destUrl: `srt://${ip}:${p}${query}` }) }).catch(() => {});
  let got = '';
  for (let i = 0; i < 40 && !got; i++) {
    await wait(50);
    for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
      try { got ||= fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').find((x) => x.startsWith(`srt://${ip}:${p}`)) ?? ''; } catch { /* the process ended */ }
    }
  }
  ctl.abort();
  await req;
  check(`latency default, ${name}`, got === `srt://${ip}:${p}${want}`, got || 'no sender seen');
}

// The push must stop when the client goes away.
{
  const senders = () => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
    try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('-progress'); } catch { return false; }
  }).length;
  const p = port++;
  const rx = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-i', `srt://0.0.0.0:${p}?mode=listener&${LATENCY}`, '-c', 'copy', `${dir}/gone.ts`], { stdio: 'ignore' });
  await wait(700);
  const ctl = new AbortController();
  const req = egress({ method: 'POST', signal: ctl.signal, body: JSON.stringify({ target: 'srt', objectUrl: `https://${ip}:8443/long.mp4`, destUrl: `srt://${ip}:${p}${Q}` }) }).catch(() => {});
  await wait(3000);
  const before = senders();
  ctl.abort();
  await req;
  await wait(1000);
  const after = senders();
  rx.kill('SIGKILL');
  check('client disconnects', before === 1 && after === 0, `${before} sender running before, ${after} after`);
}

// A broken request must not end the server, which would also end every other push.
{
  const p = port++;
  const rx = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-i', `srt://0.0.0.0:${p}?mode=listener&${LATENCY}`, '-c', 'copy', `${dir}/other.ts`], { stdio: 'ignore' });
  await wait(700);
  const other = push('short.mp4', p, Q).catch((err) => ({ status: String(err) }));
  await wait(1000);
  const sock = net.connect(8080, '127.0.0.1');
  sock.on('error', () => {});
  sock.write('POST /egress HTTP/1.1\r\nHost: x\r\nContent-Length: 500\r\n\r\n{"target":');
  await wait(300);
  sock.destroy();
  await wait(300);
  for (const body of ['null', '[]', '7']) {
    const status = await egress({ method: 'POST', body }).then((r) => r.status, String);
    check(`body is ${body}`, status === 400, `http ${status}`);
  }
  // A request target that is not a valid URL.
  const raw = net.connect(8080, '127.0.0.1');
  raw.on('error', () => {});
  raw.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  await wait(300);
  raw.destroy();
  const r = await other;
  rx.kill('SIGKILL');
  check('other push survives broken requests', r.status === 200 && srv.exitCode === null, `http ${r.status}, server exit code ${srv.exitCode}`);
}

srv.kill();
console.log(failed ? `SMOKE FAILED (${failed})` : 'SMOKE PASS');
process.exit(failed ? 1 : 0);

