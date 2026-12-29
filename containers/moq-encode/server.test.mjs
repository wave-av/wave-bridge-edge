// server.test.mjs — malformed requests must not end the server. Each test starts the real server.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SECRET = 'local-test-only';
const AUTH = `x-wave-internal: ${SECRET}\r\n`;
const UPGRADE = `Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n`;

/** Send raw bytes and return what came back once the socket closes, or after 500 ms. */
async function raw(port, bytes, { hangUp = false } = {}) {
  const sock = net.connect(port, '127.0.0.1');
  let got = '';
  sock.on('data', (b) => { got += b; });
  sock.on('error', () => {});
  await once(sock, 'connect');
  sock.write(bytes);
  if (hangUp) setTimeout(() => sock.resetAndDestroy(), 100);
  await Promise.race([once(sock, 'close'), new Promise((r) => setTimeout(r, 500))]);
  sock.destroy();
  return got;
}

for (const [name, bytes, want, opts] of [
  ['upgrade with an invalid URL', `GET // HTTP/1.1\r\nHost: x\r\n${UPGRADE}\r\n`, /^$/],
  ['request with an invalid URL', 'GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n', /^HTTP\/1.1 400 /],
  ['upgrade with broken percent-encoding', `GET /publish/% HTTP/1.1\r\nHost: x\r\n${AUTH}${UPGRADE}\r\n`, /^$/],
  ['body that is null', `POST /start HTTP/1.1\r\nHost: x\r\n${AUTH}Content-Length: 4\r\nConnection: close\r\n\r\nnull`, /^HTTP\/1.1 400 /],
  ['client that leaves mid-body', `POST /start HTTP/1.1\r\nHost: x\r\n${AUTH}Content-Length: 500\r\n\r\n{"org":`, /^$/, { hangUp: true }],
  ['upgrade without the secret', `GET /publish/room-1 HTTP/1.1\r\nHost: x\r\n${UPGRADE}\r\n`, /^HTTP\/1.1 401 /],
  ['valid upgrade', `GET /publish/room-1 HTTP/1.1\r\nHost: x\r\n${AUTH}${UPGRADE}\r\n`, /^HTTP\/1.1 101 /],
]) {
  test(`${name} leaves the server running`, async () => {
    const srv = spawn(process.execPath, [fileURLToPath(new URL('server.mjs', import.meta.url))],
      { env: { ...process.env, PORT: '0', WAVE_INTERNAL_SECRET: SECRET }, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const { listen } = JSON.parse(String((await once(srv.stdout, 'data'))[0]));
      assert.match(await raw(listen, bytes, opts), want);
      assert.equal(srv.exitCode, null, 'the server process ended');
      const health = await fetch(`http://127.0.0.1:${listen}/health`);
      assert.equal(health.status, 200);
    } finally {
      srv.kill('SIGKILL');
    }
  });
}
