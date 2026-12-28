// GET /soak?out=NAME may write only inside the server's own soak folder, and a malformed address must not end the
// server. Run: node --test containers/moq/soak-out.test.mjs
// The real server.mjs runs beside a stand-in for moq-strand.mjs, so no relay is needed.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'soak-out-'));
const folder = join(root, 'wave-soak');
const operatorFile = join(root, 'operator.json');
let server, base, port;

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

before(async () => {
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  copyFileSync(fileURLToPath(new URL('./server.mjs', import.meta.url)), join(root, 'server.mjs'));
  writeFileSync(join(root, 'moq-strand.mjs'), "process.stderr.write('MOQ_STRAND_READY\\n'); process.stdin.resume(); setInterval(() => {}, 1000);");
  server = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), TMPDIR: root, SOAK_OUT: operatorFile },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the server did not start');
});
after(() => { server?.kill(); rmSync(root, { recursive: true }); });

const soak = (out) => fetch(`${base}/soak?seconds=1&out=${encodeURIComponent(out)}`);

// fetch() corrects a malformed address, so this sends the request line as it is.
const statusOf = (address) => new Promise((resolve, reject) => {
  let answer = '';
  const s = connect(port, '127.0.0.1', () => s.write(`GET ${address} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
  s.on('data', (d) => { answer += d; });
  s.on('error', reject);
  s.on('close', () => resolve(answer.split(' ')[1]));
});

test('answers 400 to a malformed address and keeps running', async () => {
  for (const address of ['//', 'http://', '//soak:99999/']) assert.equal(await statusOf(address), '400', address);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test('refuses every name that is not a plain file name', async () => {
  const outside = join(root, 'outside.json');
  for (const out of [outside, '../outside.json', 'a/b.json', '..', '.', '.hidden', '', 'a\\b', 'a\0b', 'a\nb', 'x'.repeat(101)]) {
    assert.equal((await soak(out)).status, 400, JSON.stringify(out));
  }
  assert.equal(existsSync(outside), false);
});

test('writes the receipt and its marker into the soak folder', async () => {
  assert.equal((await soak('run-1.json')).status, 200);
  assert.equal(JSON.parse(readFileSync(join(folder, 'run-1.json'), 'utf8')).service, 'wave-moq-bridge-soak');
  assert.match(readFileSync(join(folder, 'run-1.json.done'), 'utf8'), /^ok=/);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
});

test('replaces the whole content of an older file', async () => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'old.json'), 'x'.repeat(100_000));
  assert.equal((await soak('old.json')).status, 200);
  assert.equal(JSON.parse(readFileSync(join(folder, 'old.json'), 'utf8')).service, 'wave-moq-bridge-soak');
});

test('does not follow a link in the soak folder', async () => {
  const target = join(root, 'target.json');
  writeFileSync(target, 'untouched');
  mkdirSync(folder, { recursive: true });
  symlinkSync(target, join(folder, 'link.json'));
  assert.equal((await soak('link.json')).status, 200);
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
  symlinkSync(target, join(folder, 'marker.json.done'));
  assert.equal((await soak('marker.json')).status, 200);
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});

test('does not follow a link in place of the soak folder', async () => {
  const elsewhere = join(root, 'elsewhere');
  const aside = join(root, 'aside');
  mkdirSync(elsewhere);
  mkdirSync(folder, { recursive: true });
  renameSync(folder, aside);
  symlinkSync(elsewhere, folder);
  try {
    assert.equal((await soak('run-2.json')).status, 502);
    assert.deepEqual(readdirSync(elsewhere), []);
  } finally {
    unlinkSync(folder);
    renameSync(aside, folder);
  }
});

test('is not blocked by a named pipe in the soak folder', { timeout: 20_000 }, async () => {
  mkdirSync(folder, { recursive: true });
  execFileSync('mkfifo', [join(folder, 'pipe.json')]);
  const signal = AbortSignal.timeout(10_000);
  assert.equal((await fetch(`${base}/soak?seconds=1&out=pipe.json`, { signal })).status, 200);
  assert.equal((await fetch(`${base}/health`, { signal })).status, 200);
});

test('still writes to the path that the operator set', async () => {
  assert.equal((await fetch(`${base}/soak?seconds=1`)).status, 200);
  assert.equal(JSON.parse(readFileSync(operatorFile, 'utf8')).service, 'wave-moq-bridge-soak');
});
