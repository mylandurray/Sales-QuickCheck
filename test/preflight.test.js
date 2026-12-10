const test = require('node:test');
const assert = require('node:assert/strict');
const PDFLib = require('pdf-lib');
const { PDFDocument, PDFName, StandardFonts, rgb, cmyk } = PDFLib;
const AddBleed = require('../src/bleed.js');
const QuickPreflight = require('../src/preflight.js');
const { png, jpg } = require('./fixtures.js');

let pdfjsMod;
async function openWithPdfjs(bytes) {
  if (!pdfjsMod) pdfjsMod = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjsMod.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  doc._ops = pdfjsMod.OPS;
  return doc;
}

test('CMYK-only PDF reports cmyk and no spots', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  page.drawRectangle({ x: 20, y: 20, width: 100, height: 100, color: cmyk(0.8, 0.2, 0, 0) });
  const bytes = await doc.save();

  const res = await QuickPreflight.inspectPdf(PDFLib, bytes, [{ wMm: 70.6, hMm: 70.6 }], null);
  assert.equal(res.colour.mode, 'cmyk');
  assert.equal(res.colour.hasCmyk, true);
  assert.equal(res.colour.hasRgb, false);
  assert.equal(res.spots.length, 0);
});

test('RGB vector PDF reports rgb and lists affected page', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  page.drawRectangle({ x: 20, y: 20, width: 100, height: 100, color: rgb(0.9, 0.1, 0.2) });
  const bytes = await doc.save();

  const res = await QuickPreflight.inspectPdf(PDFLib, bytes, [{ wMm: 70.6, hMm: 70.6 }], null);
  assert.equal(res.colour.mode, 'rgb');
  assert.equal(res.colour.hasRgb, true);
  assert.deepEqual(res.colour.rgbPages, [1]);
  assert.deepEqual(res.colour.rgbVectorPages, [1]);
});

test('Mixed CMYK + RGB across pages reports mixed and exact RGB page', async () => {
  const doc = await PDFDocument.create();
  const p1 = doc.addPage([200, 200]);
  p1.drawRectangle({ x: 10, y: 10, width: 100, height: 100, color: cmyk(0, 1, 1, 0) });
  const p2 = doc.addPage([200, 200]);
  p2.drawRectangle({ x: 10, y: 10, width: 100, height: 100, color: rgb(0, 0.5, 1) });
  const bytes = await doc.save();

  const res = await QuickPreflight.inspectPdf(PDFLib, bytes, [{ wMm: 70.6, hMm: 70.6 }, { wMm: 70.6, hMm: 70.6 }], null);
  assert.equal(res.colour.mode, 'mixed');
  assert.equal(res.colour.hasCmyk, true);
  assert.equal(res.colour.hasRgb, true);
  assert.deepEqual(res.colour.rgbPages, [2]);
});

test('Spot colours: Pantone ink + CutContour tech spot detected, All registration ignored', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const ctx = doc.context;

  // Build Separation spaces: PANTONE 485 C (ink), CutContour (tech), and All (registration - must be ignored)
  const makeSep = (name, c1) => ctx.obj([
    PDFName.of('Separation'),
    PDFName.of(name),
    PDFName.of('DeviceCMYK'),
    ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: c1, N: 1 }),
  ]);

  const csDict = ctx.obj({
    CS1: makeSep('PANTONE#20485#20C', [0, 0.95, 1, 0]),
    CS2: makeSep('CutContour', [0, 1, 0, 0]),
    CS3: makeSep('All', [1, 1, 1, 1]),
  });
  page.node.set(PDFName.of('Resources'), ctx.obj({ ColorSpace: csDict }));

  // Paint using CS1 and CS2 in content stream
  const stream = ctx.flateStream('/CS1 cs 1 sc 10 10 50 50 re f /CS2 CS 1 SC 5 5 190 190 re S');
  page.node.set(PDFName.of('Contents'), ctx.register(stream));

  const bytes = await doc.save();
  const res = await QuickPreflight.inspectPdf(PDFLib, bytes, [{ wMm: 70.6, hMm: 70.6 }], null);

  assert.equal(res.spots.length, 2);
  assert.equal(res.spots[0].name, 'PANTONE 485 C');
  assert.equal(res.spots[0].kind, 'ink');
  assert.equal(res.spots[0].used, true);
  assert.match(res.spots[0].swatch, /^#[0-9a-f]{6}$/);

  assert.equal(res.spots[1].name, 'CutContour');
  assert.equal(res.spots[1].kind, 'tech');
  assert.equal(res.spots[1].used, true);
  assert.equal(res.spots[1].swatch, '#ff00ff'); // 0, 1, 0, 0 CMYK -> magenta
});

test('Unembedded standard font is flagged', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Hello sales', { x: 40, y: 100, size: 14, font: helv });
  const bytes = await doc.save();

  const res = await QuickPreflight.inspectPdf(PDFLib, bytes, [{ wMm: 70.6, hMm: 70.6 }], null);
  assert.equal(res.fonts.unembedded.length, 1);
  assert.equal(res.fonts.unembedded[0].name, 'Helvetica');
  assert.deepEqual(res.fonts.unembedded[0].pages, [1]);
});

test('Effective image resolution via pdf.js flags low-res and passes 300 ppi', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const pngBytes = png({ width: 100, height: 100 });
  const img = await doc.embedPng(pngBytes);
  // Placed at 100x100 pt -> 72 ppi (red)
  page.drawImage(img, { x: 20, y: 20, width: 100, height: 100 });
  // Placed at 24x24 pt -> 300 ppi (ok)
  page.drawImage(img, { x: 200, y: 200, width: 24, height: 24 });
  const bytes = await doc.save();

  const bleedRes = await AddBleed.addBleed(PDFLib, bytes, 'pdf', { bleedMm: 3, marks: false });
  const pdfjsDoc = await openWithPdfjs(bytes);
  try {
    const res = await QuickPreflight.inspectPdf(PDFLib, bytes, bleedRes.pages, pdfjsDoc);
    assert.equal(res.images.count, 2);
    assert.equal(res.images.lowestPpi, 72);
    assert.equal(res.images.lowRes.length, 1);
    assert.equal(res.images.lowRes[0].ppi, 72);
    assert.equal(res.images.lowRes[0].level, 'bad');
    assert.ok(Array.isArray(res.images.lowRes[0].rect));
  } finally {
    await pdfjsDoc.loadingTask.destroy();
  }
});

test('Safe zone flags text within 3 mm of trim and ignores text safely inside', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  // Very close to left edge (~2 pt = 0.7 mm)
  page.drawText('Too close', { x: 2, y: 100, size: 12, font: helv });
  // Safely inside (~40 pt = 14 mm)
  page.drawText('Safe text', { x: 40, y: 100, size: 12, font: helv });
  const bytes = await doc.save();

  const bleedRes = await AddBleed.addBleed(PDFLib, bytes, 'pdf', { bleedMm: 3, marks: false });
  const pdfjsDoc = await openWithPdfjs(bytes);
  try {
    const res = await QuickPreflight.inspectPdf(PDFLib, bytes, bleedRes.pages, pdfjsDoc, { safeZoneMm: 3 });
    assert.equal(res.safeZone.hits.length, 1);
    assert.equal(res.safeZone.hits[0].edge, 'left');
    assert.ok(res.safeZone.hits[0].distMm < 3);
  } finally {
    await pdfjsDoc.loadingTask.destroy();
  }
});

test('Hidden layers and annotations are detected', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const ctx = doc.context;

  // Add a hidden OCG layer
  const ocg = ctx.register(ctx.obj({ Type: PDFName.of('OCG'), Name: PDFLib.PDFString.of('Die Line') }));
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({
    OCGs: [ocg],
    D: { BaseState: PDFName.of('ON'), OFF: [ocg] },
  }));

  // Add a Text annotation (sticky note)
  const annot = ctx.register(ctx.obj({
    Type: PDFName.of('Annot'),
    Subtype: PDFName.of('Text'),
    Rect: [20, 20, 40, 40],
  }));
  page.node.set(PDFName.of('Annots'), ctx.obj([annot]));

  const bytes = await doc.save();
  const res = await QuickPreflight.inspectPdf(PDFLib, bytes, [{ wMm: 70.6, hMm: 70.6 }], null);

  assert.equal(res.layers.total, 1);
  assert.deepEqual(res.layers.hidden, ['Die Line']);
  assert.equal(res.annotations.count, 1);
  assert.deepEqual(res.annotations.pages, [1]);
});

test('inspectImage checks PNG/JPG resolution and colour mode', () => {
  const pngBytes = png({ width: 300, height: 300 });
  // Placed at 100x100 mm -> ~76 ppi (red)
  const res = QuickPreflight.inspectImage(pngBytes, 'png', [{ wMm: 100, hMm: 100, srcSizeMm: [100, 100] }]);
  assert.equal(res.colour.mode, 'rgb');
  assert.equal(res.images.lowestPpi, 76);
  assert.equal(res.images.lowRes.length, 1);
  assert.equal(res.images.lowRes[0].level, 'bad');

  const cmykJpg = jpg({ width: 1200, height: 1200, comps: 4 });
  // Placed at 100x100 mm -> ~305 ppi (ok) and CMYK
  const res2 = QuickPreflight.inspectImage(cmykJpg, 'jpg', [{ wMm: 100, hMm: 100, srcSizeMm: [100, 100] }]);
  assert.equal(res2.colour.mode, 'cmyk');
  assert.equal(res2.images.lowRes.length, 0);
  assert.ok(res2.images.lowestPpi >= 300);
});

test('formatPages and buildSummary format clean output', () => {
  assert.equal(QuickPreflight.formatPages([1, 2, 3, 5, 7, 8]), 'pp. 1–3, 5, 7–8');
  assert.equal(QuickPreflight.formatPages([4]), 'p. 4');
  const txt = QuickPreflight.buildSummary('brochure.pdf', '1 item to check', 'A4 portrait (210 × 297 mm)', [
    { label: 'Bleed', level: 'warn', title: 'No bleed', text: 'Fix adds it.' },
    { label: 'Colour', level: 'ok', title: 'CMYK', text: '' },
  ]);
  assert.match(txt, /Artwork check: brochure\.pdf/);
  assert.match(txt, /\[CHECK\] Bleed: No bleed — Fix adds it\./);
  assert.match(txt, /\[OK\] Colour: CMYK/);
});

test('calcSra3Layout computes ups for standard sizes and warns when oversized', () => {
  // A4 portrait + 3mm bleed -> 2-up on SRA3 (450x320, 5mm margin)
  const a4 = QuickPreflight.calcSra3Layout(210, 297, 3, 5);
  assert.equal(a4.fits, true);
  assert.equal(a4.ups, 2);

  // A5 + 3mm bleed -> 4-up
  const a5 = QuickPreflight.calcSra3Layout(148, 210, 3, 5);
  assert.equal(a5.fits, true);
  assert.equal(a5.ups, 4);

  // A3 + 3mm bleed -> 1-up (rotated)
  const a3 = QuickPreflight.calcSra3Layout(297, 420, 3, 5);
  assert.equal(a3.fits, true);
  assert.equal(a3.ups, 1);
  assert.equal(a3.rotated, true);

  // Business card 85x55 + 3mm bleed + 3mm gutter -> 21-up (7x3 rotated)
  const bc = QuickPreflight.calcSra3Layout(85, 55, 3, 5, 3);
  assert.equal(bc.fits, true);
  assert.equal(bc.ups, 21);
  assert.equal(bc.gutter, 3);

  // DL 99x210 + 3mm bleed + 3mm gutter -> 6-up (2x3 rotated)
  const dl = QuickPreflight.calcSra3Layout(99, 210, 3, 5, 3);
  assert.equal(dl.fits, true);
  assert.equal(dl.ups, 6);

  // A6 105x148 + 3mm bleed + 3mm gutter -> 8-up (4x2)
  const a6 = QuickPreflight.calcSra3Layout(105, 148, 3, 5, 3);
  assert.equal(a6.fits, true);
  assert.equal(a6.ups, 8);

  // A2 (420x594) -> does not fit on SRA3
  const a2 = QuickPreflight.calcSra3Layout(420, 594, 3, 5);
  assert.equal(a2.fits, false);
  assert.equal(a2.ups, 0);
  assert.equal(a2.fitsWithoutBleed, false);

  // 438x308 with 3mm bleed -> exceeds 440x310 with bleed, fits without bleed
  const tight = QuickPreflight.calcSra3Layout(438, 308, 3, 5);
  assert.equal(tight.fits, false);
  assert.equal(tight.fitsWithoutBleed, true);
});

test('detectRasterCropMarks finds baked-in corner crop marks and ignores unmarked artwork', () => {
  const MM = 72 / 25.4;
  // Build a 178 x 240 mm raster canvas at 4 px/mm (712 x 960 px) with A5 (148 x 210 mm) trim centred (15 mm margin)
  const pxPerMm = 4;
  const pageWMm = 178, pageHMm = 240;
  const pxW = pageWMm * pxPerMm, pxH = pageHMm * pxPerMm;
  const rgba = new Uint8Array(pxW * pxH * 4).fill(255); // white background

  const fillRect = (x0Mm, y0Mm, x1Mm, y1Mm, r, g, b) => {
    const ix0 = Math.max(0, Math.round(x0Mm * pxPerMm));
    const iy0 = Math.max(0, Math.round(y0Mm * pxPerMm));
    const ix1 = Math.min(pxW, Math.round(x1Mm * pxPerMm));
    const iy1 = Math.min(pxH, Math.round(y1Mm * pxPerMm));
    for (let y = iy0; y < iy1; y++) {
      for (let x = ix0; x < ix1; x++) {
        const idx = (y * pxW + x) * 4;
        rgba[idx] = r; rgba[idx + 1] = g; rgba[idx + 2] = b; rgba[idx + 3] = 255;
      }
    }
  };

  // Coloured artwork with 3 mm bleed inside trim (12..166 x 12..228 mm)
  fillRect(12, 12, 166, 228, 40, 120, 200);

  // Without crop marks -> must return null
  assert.equal(QuickPreflight.detectRasterCropMarks(rgba, pxW, pxH, pageWMm * MM, pageHMm * MM), null);

  // Draw 8 thin black crop marks at trim (15..163 x 15..225 mm), offset 4 mm, length 6 mm, 0.4 mm thick
  const drawMarks = (x0, y0, x1, y1, off, len) => {
    const t = 0.35;
    // Vertical marks (top & bottom)
    for (const x of [x0, x1]) {
      fillRect(x - t / 2, y0 - off - len, x + t / 2, y0 - off, 0, 0, 0);
      fillRect(x - t / 2, y1 + off, x + t / 2, y1 + off + len, 0, 0, 0);
    }
    // Horizontal marks (left & right)
    for (const y of [y0, y1]) {
      fillRect(x0 - off - len, y - t / 2, x0 - off, y + t / 2, 0, 0, 0);
      fillRect(x1 + off, y - t / 2, x1 + off + len, y + t / 2, 0, 0, 0);
    }
  };

  drawMarks(15, 15, 163, 225, 4, 6);
  const hit = QuickPreflight.detectRasterCropMarks(rgba, pxW, pxH, pageWMm * MM, pageHMm * MM);
  assert.ok(hit, 'expected raster crop marks to be detected');
  assert.ok(Math.abs(hit.wMm - 148) < 0.8, `expected ~148 mm, got ${hit.wMm}`);
  assert.ok(Math.abs(hit.hMm - 210) < 0.8, `expected ~210 mm, got ${hit.hMm}`);

  // Add outer bleed marks at 12..166 x 12..228 -> must still pick the INNER trim (148 x 210 mm)
  drawMarks(12, 12, 166, 228, 4, 5);
  const inner = QuickPreflight.detectRasterCropMarks(rgba, pxW, pxH, pageWMm * MM, pageHMm * MM);
  assert.ok(inner, 'expected inner trim to be detected with bleed marks present');
  assert.ok(Math.abs(inner.wMm - 148) < 0.8, `expected inner ~148 mm, got ${inner.wMm}`);
  assert.ok(Math.abs(inner.hMm - 210) < 0.8, `expected inner ~210 mm, got ${inner.hMm}`);
});

test('findCropMarks ignores 0% tint (white) knockout strokes beside real marks', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([251, 372]);
  const ctx = doc.context;
  const sep = ctx.obj([
    PDFName.of('Separation'),
    PDFName.of('All'),
    PDFName.of('DeviceCMYK'),
    ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [1, 1, 1, 1], N: 1 }),
  ]);
  page.node.set(PDFName.of('Resources'), ctx.obj({ ColorSpace: ctx.obj({ Cs1: sep }) }));

  // Real black crop marks for 65 x 95 mm (x: 33.5..217.76, y: 54.11..323.40) + phantom white (0 SCN) lines inside
  const ops = [
    '/Cs1 CS 1 SCN 0.25 w',
    '33.5 21.11 m 33.5 48.11 l S',
    '33.5 329.40 m 33.5 356.40 l S',
    '217.76 21.11 m 217.76 48.11 l S',
    '217.76 329.40 m 217.76 356.40 l S',
    '0.5 54.11 m 27.5 54.11 l S',
    '223.76 54.11 m 250.76 54.11 l S',
    '0.5 323.40 m 27.5 323.40 l S',
    '223.76 323.40 m 250.76 323.40 l S',
    // Phantom white (0% tint) lines at y=72.11 and y=305.40
    '/Cs1 CS 0 SCN 1.25 w',
    '5 72.11 m 23 72.11 l S',
    '228.26 72.11 m 246.26 72.11 l S',
    '5 305.40 m 23 305.40 l S',
    '228.26 305.40 m 246.26 305.40 l S',
  ].join('\n');
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(ops)));

  const bytes = await doc.save();
  const res = await AddBleed.addBleed(PDFLib, bytes, 'pdf', { bleedMm: 3, marks: false });
  assert.equal(res.pages[0].trimFrom, 'marks');
  assert.ok(Math.abs(res.pages[0].wMm - 65) < 0.2);
  assert.ok(Math.abs(res.pages[0].hMm - 95) < 0.2);
});
