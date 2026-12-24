// media.test.mjs — a broken stream must not end the server or cost another stream a frame.
// The real server.mjs runs with stand-ins for ffmpeg and the publisher first on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const SECRET = 'local-test-only';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every payload is 8 bytes. ENCSTOP! makes ffmpeg stop reading, PUBSTOP! does the same to the publisher.
// Both stay alive for a second, so the next write always meets a closed pipe. They read a copy of stdin
// (fd 3), because Node never closes fd 0 itself.
const INPUT = "const input = new (require('node:net').Socket)({ fd: 3, readable: true, writable: false });";
const STOP_READING = 'input.destroy(); setTimeout(() => process.exit(1), 1000); return;';
const FFMPEG = `${INPUT}
const port = /^rtp:.*:(\\d+)$/.exec(process.argv.at(-1))?.[1];
const sock = port && require('node:dgram').createSocket('udp4');
if (!port) process.stdout.write(Buffer.alloc(32));
let acc = Buffer.alloc(0);
input.on('data', (d) => {
  acc = Buffer.concat([acc, d]);
  for (; acc.length >= 8; acc = acc.subarray(8)) {
    const body = acc.subarray(0, 8);
    if (body.toString() === 'ENCSTOP!') { ${STOP_READING} }
    if (port) { sock.send(Buffer.concat([Buffer.alloc(12), body]), port, '127.0.0.1'); continue; }
    const head = Buffer.alloc(12);
    head.writeUInt32LE(8, 0);
    process.stdout.write(Buffer.concat([head, body]));
  }
});
input.on('end', () => sock?.close());
`;
const PUBLISHER = `${INPUT}
const fs = require('node:fs');
const track = process.argv.at(-1);
fs.writeFileSync(__dirname + '/' + track + '.pid', String(process.pid));
setTimeout(() => process.stderr.write('MOQ_STRAND_READY\\n'), track === 'v-slow' ? 700 : 0);
let acc = Buffer.alloc(0);
input.on('data', (d) => {
  acc = Buffer.concat([acc, d]);
  for (; acc.length >= 12; acc = acc.subarray(12)) {
    const body = acc.subarray(4, 12).toString();
    if (body === 'PUBSTOP!') { ${STOP_READING} }
    fs.appendFileSync(__dirname + '/' + track + '.frames', body + '\\n');
  }
});
if (track === 'v-slow') setInterval(() => {}, 1000);
`;

function frame(uid, kind, body) {
  const head = Buffer.alloc(10 + uid.length);
  head[0] = kind === 'video' ? 1 : 0;
  head[1] = uid.length;
  head.write(uid, 2);
  head.writeUInt32BE(body.length, 6 + uid.length);
  return Buffer.concat([head, Buffer.from(body)]);
}

/** Start the server and hand `run` the helpers, then clean up. */
async function withServer(run) {
  const dir = mkdtempSync(join(tmpdir(), 'moq-encode-'));
  const program = (name, code) => {
    writeFileSync(join(dir, `${name}.cjs`), code);
    writeFileSync(join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${dir}/${name}.cjs" "$@" 3<&0 0</dev/null\n`);
    chmodSync(join(dir, name), 0o755);
  };
  program('ffmpeg', FFMPEG);
  program('node', PUBLISHER);
  const srv = spawn(process.execPath, [fileURLToPath(new URL('server.mjs', import.meta.url))],
    { env: { PATH: dir, PORT: '0', WAVE_INTERNAL_SECRET: SECRET }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  srv.stderr.on('data', (b) => { stderr += b; });
  try {
    const { listen } = JSON.parse(String((await once(srv.stdout, 'data'))[0]));
    const alive = () => assert.equal(srv.exitCode, null, `the server process ended: ${/Error: .*/.exec(stderr)?.[0]}`);
    const delivered = (track) => {
      const file = join(dir, `${track}.frames`);
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
    };
    await run({
      dir, alive, delivered,
      async connect(room) {
        const ws = new WebSocket(`ws://127.0.0.1:${listen}/publish/${room}`, { headers: { 'x-wave-internal': SECRET } });
        ws.on('error', () => {});
        await once(ws, 'open');
        return ws;
      },
      async until(what, ok, ms = 8000) {
        for (const end = Date.now() + ms; !ok(); await sleep(20)) {
          alive();
          assert.ok(Date.now() < end, `timed out: ${what}`);
        }
      },
      async health() {
        alive();
        assert.equal((await fetch(`http://127.0.0.1:${listen}/health`)).status, 200);
      },
    });
  } finally {
    srv.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Break the stream "bad" while "good" sends 100 frames. All 100 must arrive, in order. */
async function breakOne({ connect, until, delivered, health }, kind, body, before = () => {}) {
  const good = await connect('room-good');
  const want = Array.from({ length: 100 }, (_, i) => `F${String(i).padStart(7, '0')}`);
  good.send(frame('good', 'video', want[0]));
  await until('first good frame', () => delivered('v-good').length === 1);
  before();
  const bad = await connect('room-bad');
  for (const f of want.slice(1)) {
    good.send(frame('good', 'video', f));
    if (bad.readyState === WebSocket.OPEN) bad.send(frame('bad', kind, body));
    await sleep(10);
  }
  await until('100 good frames', () => delivered('v-good').length >= 100);
  assert.deepEqual(delivered('v-good'), want);
  await health();
  return bad;
}

/** After the pause, a good frame on the broken stream must get through again. */
async function recovers({ until, delivered }, bad, kind) {
  const track = `${kind === 'video' ? 'v' : 'a'}-bad`;
  await until('the broken stream to recover', () => {
    bad.send(frame('bad', kind, 'RECOVER!'));
    return delivered(track).includes('RECOVER!');
  });
}

for (const kind of ['video', 'audio']) {
  for (const [who, body] of [['ffmpeg', 'ENCSTOP!'], ['the publisher', 'PUBSTOP!']]) {
    test(`${who} stops reading ${kind}: the other stream keeps every frame`, () => withServer(async (s) => {
      await recovers(s, await breakOne(s, kind, body), kind);
    }));
  }
}

test('audio port already in use: the other stream keeps every frame', () => withServer(async (s) => {
  const taken = dgram.createSocket('udp4').bind(15000, '127.0.0.1');
  await once(taken, 'listening');
  try {
    await recovers(s, await breakOne(s, 'audio', 'GOODBODY'), 'audio');
  } finally {
    taken.close();
  }
}));

for (const [who, file] of [['ffmpeg', 'ffmpeg'], ['the publisher', 'node']]) {
  test(`${who} cannot start: the other stream keeps every frame`, () => withServer(async (s) => {
    await breakOne(s, 'video', 'GOODBODY', () => rmSync(join(s.dir, file)));
  }));
}

test('a client that leaves while its publisher starts leaves no publisher behind', () => withServer(async (s) => {
  const ws = await s.connect('room-slow');
  const pidFile = join(s.dir, 'v-slow.pid');
  ws.send(frame('slow', 'video', 'GOODBODY'));
  await s.until('the publisher to start', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  ws.close();
  try {
    await s.until('the publisher to end', () => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, 4000);
  } finally {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ended, as it should */ }
  }
}));
