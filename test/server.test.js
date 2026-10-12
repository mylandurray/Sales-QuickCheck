const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Starts the service on a free port with a temporary jobs folder.
async function start(t, jobsDir) {
  const { createApp } = await import('../server.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quickcheck-'));
  const page = path.join(root, 'page.html');
  fs.writeFileSync(page, '<title>QuickCheck</title>');
  jobsDir = jobsDir || path.join(root, 'jobs');
  if (!jobsDir.endsWith('gone')) fs.mkdirSync(jobsDir);
  const app = createApp({ jobsDir, page });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  t.after(() => { app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { url: `http://127.0.0.1:${app.address().port}/`, jobsDir, root };
}
const put = (url, p, body) => fetch(url + p, { method: 'PUT', body });

test('serves the page and answers the ping', async (t) => {
  const { url } = await start(t);
  assert.match(await (await fetch(url)).text(), /QuickCheck/);
  assert.deepStrictEqual(await (await fetch(url + 'api/ping')).json(), { ok: true });
});

test('makes the job folder and saves files into it', async (t) => {
  const { url, jobsDir } = await start(t);
  assert.deepStrictEqual(await (await fetch(url + 'api/jobs/12345')).json(), { exists: false, files: [] });
  assert.strictEqual((await put(url, 'api/jobs/12345/files/' + encodeURIComponent('A B_bleed.pdf'), '%PDF-one')).status, 201);
  assert.strictEqual((await put(url, 'api/jobs/12345/files/two.pdf', '%PDF-two')).status, 201);
  assert.strictEqual(fs.readFileSync(path.join(jobsDir, '12345', 'A B_bleed.pdf'), 'utf8'), '%PDF-one');
  const job = await (await fetch(url + 'api/jobs/12345')).json();
  assert.deepStrictEqual([job.exists, job.files.sort()], [true, ['A B_bleed.pdf', 'two.pdf']]); // no leftover .part files
});

test('only replaces a file when asked to', async (t) => {
  const { url, jobsDir } = await start(t);
  await put(url, 'api/jobs/7/files/a.pdf', 'old');
  assert.strictEqual((await put(url, 'api/jobs/7/files/a.pdf', 'new')).status, 409);
  assert.strictEqual(fs.readFileSync(path.join(jobsDir, '7', 'a.pdf'), 'utf8'), 'old');
  assert.strictEqual((await put(url, 'api/jobs/7/files/a.pdf?replace=1', 'new')).status, 201);
  assert.strictEqual(fs.readFileSync(path.join(jobsDir, '7', 'a.pdf'), 'utf8'), 'new');
});

test('two uploads of the same new file: one wins, the other is told', async (t) => {
  const { url, jobsDir } = await start(t);
  const big = (c) => c.repeat(4 << 20);
  const res = await Promise.all([put(url, 'api/jobs/9/files/a.pdf', big('a')), put(url, 'api/jobs/9/files/a.pdf', big('b'))]);
  assert.deepStrictEqual(res.map((r) => r.status).sort(), [201, 409]);
  const kept = fs.readFileSync(path.join(jobsDir, '9', 'a.pdf'), 'utf8');
  assert.strictEqual(kept, big(res[0].status === 201 ? 'a' : 'b'));
  assert.deepStrictEqual(fs.readdirSync(path.join(jobsDir, '9')), ['a.pdf']);
});

test('refuses names that would leave the jobs folder', async (t) => {
  const { url, root } = await start(t);
  for (const p of ['api/jobs/..%2F..%2Fx/files/a.pdf', 'api/jobs/1/files/..%5Ca.pdf', 'api/jobs/1/files/.hidden', 'api/jobs/a%3Ab/files/a.pdf'])
    assert.strictEqual((await put(url, p, 'x')).status, 400, p);
  assert.deepStrictEqual(fs.readdirSync(root).sort(), ['jobs', 'page.html']);
});

test('says so when the print share is not connected', async (t) => {
  const gone = path.join(os.tmpdir(), `quickcheck-${process.pid}-gone`);
  const { url } = await start(t, gone);
  const res = await put(url, 'api/jobs/1/files/a.pdf', 'x');
  assert.strictEqual(res.status, 503);
  assert.match((await res.json()).error, /print share/);
  assert.ok(!fs.existsSync(gone));
});
