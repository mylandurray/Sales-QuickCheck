// Inlines pdf-lib, pdf.js and the bleed engine into one self-contained QuickCheck.html
// that works offline by double-clicking it.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const OUT = 'QuickCheck.html';
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const b64 = (p) => readFileSync(new URL(p, import.meta.url)).toString('base64');
const safe = (js) => js.replace(/<\/script/gi, '<\\/script');

// Build stamp: short commit hash ("-dirty" if anything other than the generated QuickCheck.html differs) and the date.
function stamp() {
  const cwd = new URL('.', import.meta.url);
  const git = (...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const date = new Date().toISOString().slice(0, 10);
  try {
    const hash = git('rev-parse', '--short', 'HEAD').trim();
    const dirty = git('status', '--porcelain').split(/\r?\n/).filter(Boolean).some((l) => l.slice(3).trim() !== OUT);
    return `${hash}${dirty ? '-dirty' : ''}, ${date}`;
  } catch (e) {
    return `unknown, ${date}`;
  }
}

// pdf.js is an ES module with a module worker, so it goes in as base64 and is loaded from blob URLs.
// Its wasm decoders (JPEG 2000 and JBIG2 images) are handed to it the same way.
const pdfjs = './node_modules/pdfjs-dist/';
const parts = {
  PDFLIB: () => safe(read('./node_modules/pdf-lib/dist/pdf-lib.min.js')),
  BLEED: () => safe(read('./src/bleed.js')),
  PREFLIGHT: () => safe(read('./src/preflight.js')),
  BUILD: () => stamp(),
  PDFJS: () => b64(pdfjs + 'build/pdf.min.mjs'),
  PDFJSWORKER: () => b64(pdfjs + 'build/pdf.worker.min.mjs'),
  OPENJPEG: () => b64(pdfjs + 'wasm/openjpeg.wasm'),
  JBIG2: () => b64(pdfjs + 'wasm/jbig2.wasm'),
};
const html = read('./src/index.html').replace(/\/\*([A-Z0-9]+)\*\//g, (m, name) => (parts[name] ? parts[name]() : m));

writeFileSync(new URL('./' + OUT, import.meta.url), html);
console.log(`${OUT} written (${(html.length / 1024).toFixed(0)} KB)`);
