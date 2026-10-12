// The QuickCheck service: serves QuickCheck.html and saves uploaded job files into the jobs folder on the
// print share. The page saves to a folder on the PC for now and does not call the save API. No dependencies.
//   JOBS_DIR=/Volumes/Print/Jobs PORT=8080 node server.mjs
import http from 'node:http';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Job numbers and file names become names on the share: one path segment, nothing hidden, nothing Windows rejects.
const okName = (n) => !!n && n.length <= 200 && !/[\\/:*?"<>|\x00-\x1f]/.test(n) && !n.startsWith('.') && !/[. ]$/.test(n);
const isDir = (p) => stat(p).then((s) => s.isDirectory(), () => false);
const missing = (err) => { if (err.code !== 'ENOENT') throw err; return null; };

export function createApp({ jobsDir, page }) {
  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const saving = new Set(); // files being written right now, so two uploads of one name can't both think it's new
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let parts;
      try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch (e) { return send(res, 400, { error: 'Bad address.' }); }
      if (req.method === 'GET' && (!parts.length || parts.join('/') === 'QuickCheck.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(await readFile(page));
      }
      if (req.method === 'GET' && parts.join('/') === 'api/ping') return send(res, 200, { ok: true });
      if (parts[0] !== 'api' || parts[1] !== 'jobs') return send(res, 404, { error: 'Not found.' });
      if (!okName(parts[2])) return send(res, 400, { error: 'That job number can\'t be used as a folder name.' });
      // The share is a mount: when it drops, its folder is gone, and nothing must be written in its place.
      if (!(await isDir(jobsDir))) return send(res, 503, { error: 'The print share isn\'t connected on the server.' });
      const dir = path.join(jobsDir, parts[2]);

      // What a job folder already holds.
      if (req.method === 'GET' && parts.length === 3) {
        const files = await readdir(dir).catch(missing);
        return send(res, 200, { exists: !!files, files: (files || []).filter((n) => !n.startsWith('.')) });
      }
      // One file into the job folder, which is made if it isn't there. Overwriting needs ?replace=1, which the
      // page only sends for a file the user has agreed to replace.
      if (req.method === 'PUT' && parts.length === 5 && parts[3] === 'files') {
        const name = parts[4];
        if (!okName(name)) return send(res, 400, { error: 'That file name can\'t be saved.' });
        await mkdir(dir).catch((err) => { if (err.code !== 'EEXIST') throw err; });
        const dest = path.join(dir, name), key = dest.toLowerCase();
        const taken = () => {
          req.resume();
          send(res, 409, { error: `${name} is already in job ${parts[2]}. Save again to choose whether to replace it.` });
        };
        const replace = url.searchParams.has('replace');
        if (!replace && saving.has(key)) return taken();
        saving.add(key);
        // Written beside the target and renamed, so a dropped upload never leaves half a PDF under the real name.
        const tmp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.part`);
        try {
          if (!replace && await stat(dest).catch(missing)) return taken();
          await pipeline(req, createWriteStream(tmp));
          await rename(tmp, dest);
        } catch (err) {
          await rm(tmp, { force: true });
          throw err;
        } finally {
          saving.delete(key);
        }
        console.log(`${new Date().toISOString()}  ${parts[2]}/${name}`);
        return send(res, 201, { ok: true });
      }
      send(res, 404, { error: 'Not found.' });
    } catch (err) {
      console.error(err);
      if (!res.headersSent) send(res, 500, { error: err.message });
      else res.destroy();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const jobsDir = process.env.JOBS_DIR, port = Number(process.env.PORT) || 8080;
  if (!jobsDir) {
    console.error('Set JOBS_DIR to the jobs folder on the print share, e.g. JOBS_DIR=/Volumes/Print/Jobs node server.mjs');
    process.exit(1);
  }
  createApp({ jobsDir, page: new URL('./QuickCheck.html', import.meta.url) })
    .listen(port, () => console.log(`QuickCheck on port ${port}, saving jobs to ${jobsDir}`));
}
