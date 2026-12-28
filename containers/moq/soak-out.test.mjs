// GET /soak?out=NAME may write only inside the server's own soak folder. Run: node --test containers/moq/soak-out.test.mjs
// The real server.mjs runs beside a stand-in for moq-strand.mjs, so no relay is needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'soak-out-'));
const folder = join(root, 'wave-soak');
const operatorFile = join(root, 'operator.json');
let server, base;

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

before(async () => {
  const port = await freePort();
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
});

test('does not follow a link in the soak folder', async () => {
  const target = join(root, 'target.json');
  writeFileSync(target, 'untouched');
  mkdirSync(folder, { recursive: true });
  symlinkSync(target, join(folder, 'link.json'));
  assert.equal((await soak('link.json')).status, 200);
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});

test('still writes to the path that the operator set', async () => {
  assert.equal((await fetch(`${base}/soak?seconds=1`)).status, 200);
  assert.equal(JSON.parse(readFileSync(operatorFile, 'utf8')).service, 'wave-moq-bridge-soak');
});
