// Smoke test for server.mjs: push real clips over SRT and count the frames the receiver got.
// Runs inside the egress image and publishes no ports. From the repository root:
//
//   docker build -t wave-srt-egress:smoke containers/srt/egress
//   docker run --rm --user 0 -v "$PWD/containers/srt/egress:/t:ro" --entrypoint bash wave-srt-egress:smoke /t/smoke.sh
import https from 'node:https';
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

for (const [name, frames] of [['short', 200], ['long', 750]]) {
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25',
    '-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-pix_fmt', 'yuv420p',
    '-g', '25', `${dir}/${name}.mp4`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
}

https.createServer({ key: fs.readFileSync(`${dir}/key.pem`), cert: fs.readFileSync(`${dir}/cert.pem`) }, (req, res) => {
  const path = new URL(req.url, 'https://x').pathname;
  if (path === '/hang.mp4') return; // never answers
  const file = dir + path;
  if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  const size = fs.statSync(file).size;
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
  const start = m ? Number(m[1]) : 0;
  const end = m && m[2] ? Number(m[2]) : size - 1;
  res.writeHead(m ? 206 : 200, { 'accept-ranges': 'bytes', 'content-length': end - start + 1, ...(m ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
  fs.createReadStream(file, { start, end }).pipe(res);
}).listen(8443);

const srv = spawn('node', [server], { env: { ...process.env, PORT: '8080', SRT_STALL_TIMEOUT_MS: '4000' }, stdio: 'ignore' });
await wait(1000);

async function push(file, port, extra = '') {
  const res = await fetch('http://127.0.0.1:8080/egress', {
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
  const got = spawnSync('ffprobe', ['-v', 'error', '-count_packets', '-select_streams', 'v', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', out], { encoding: 'utf8' }).stdout.trim().split('\n')[0];
  check(`${name} clip, options "${extra}"`, r.status === 200 && Number(got) === frames, `http ${r.status}, ${got || 0} of ${frames} frames`);
}

for (const [name, file, limit] of [['missing source', 'none.mp4', 4000], ['source that never answers', 'hang.mp4', 12000]]) {
  const t = Date.now();
  const r = await push(file, port++, `${Q}&passphrase=${SECRET}`);
  const ms = Date.now() - t;
  check(name, r.status === 502 && ms < limit && !JSON.stringify(r.body).includes(SECRET), `http ${r.status} after ${ms} ms, detail ${JSON.stringify(r.body.detail)}`);
}

srv.kill();
console.log(failed ? `SMOKE FAILED (${failed})` : 'SMOKE PASS');
process.exit(failed ? 1 : 0);

