// Sales-friendly PDF & image preflight checks that run entirely in the browser (and Node for tests).
// Works with PDFLib (pdf-lib) for raw PDF structure (colour spaces, spot colours, fonts, layers,
// annotations, content-stream colour operators) and optionally pdfjsDoc (pdfjs-dist) for exact
// placed image resolution (effective PPI) and safe-zone text proximity.

(function (root) {
  const MM = 72 / 25.4;
  const PPI_TOL = 0.5;

  const DEFAULTS = {
    minPpiFail: 150,
    minPpiWarn: 200,
    lineArtPpiFail: 600,
    lineArtPpiWarn: 1200,
    safeZoneMm: 3,
    bleedMm: 3,
  };

  // Technical spot names (cutters, creases, foils, varnishes, white ink) vs printed brand/Pantone spots.
  const TECH_SPOT_RE = /(cut|kiss|die|crease|fold|perf|score|varnish|spot\s*uv|\buv\b|foil|emboss|deboss|white|silver|gold|metallic|braille|guide|thru|through|dieline|cutter|stamp|glue|bleed|trim|register|slug)/i;

  function decodePdfName(raw) {
    if (!raw) return '';
    const s = raw.startsWith('/') ? raw.slice(1) : raw;
    const bytes = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '#' && i + 2 < s.length && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
        bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(s.charCodeAt(i) & 0xff);
      }
    }
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
    } catch (e) {
      return String.fromCharCode(...bytes);
    }
  }

  function cleanFontName(raw) {
    const s = decodePdfName(raw);
    return /^[A-Z]{6}\+/.test(s) ? s.slice(7) : s;
  }

  function cmykToHex(c, m, y, k) {
    const r = Math.round(255 * (1 - c) * (1 - k));
    const g = Math.round(255 * (1 - m) * (1 - k));
    const b = Math.round(255 * (1 - y) * (1 - k));
    return rgbToHex(r / 255, g / 255, b / 255);
  }

  function rgbToHex(r, g, b) {
    const h = (v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
    return '#' + h(r) + h(g) + h(b);
  }

  function fallbackSwatch(name, kind) {
    if (/white/i.test(name)) return '#f1f3f5';
    if (/silver|metallic/i.test(name)) return '#b8bec8';
    if (/gold/i.test(name)) return '#c9a23f';
    if (kind === 'tech') return '#e6007e';
    return '#7c5cbf';
  }

  function mul(m1, m2) {
    const [a1, b1, c1, d1, e1, f1] = m1;
    const [a2, b2, c2, d2, e2, f2] = m2;
    return [
      a1 * a2 + b1 * c2, a1 * b2 + b1 * d2,
      c1 * a2 + d1 * c2, c1 * b2 + d1 * d2,
      e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2,
    ];
  }

  function transformPt(m, x, y) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  }

  function unitSquareRect(m) {
    const pts = [
      transformPt(m, 0, 0),
      transformPt(m, 1, 0),
      transformPt(m, 0, 1),
      transformPt(m, 1, 1),
    ];
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }

  // Lightweight PDF content-stream tokenizer: yields [op, args] pairs.
  // Skips comments, string literals, hex strings, dicts and inline image payloads.
  function* tokenize(bytes) {
    const n = bytes.length;
    let i = 0;
    const args = [];
    const isWs = (c) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
    const isDelim = (c) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;

    while (i < n) {
      const c = bytes[i];
      if (isWs(c)) { i++; continue; }
      if (c === 37) { // % comment
        while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++;
        continue;
      }
      if (c === 40) { // (...) string
        let depth = 1; i++;
        while (i < n && depth > 0) {
          if (bytes[i] === 92) { i += 2; continue; }
          if (bytes[i] === 40) depth++;
          else if (bytes[i] === 41) depth--;
          i++;
        }
        args.push(null);
        continue;
      }
      if (c === 60) {
        if (bytes[i + 1] === 60) { // << dict >>
          let depth = 1; i += 2;
          while (i < n && depth > 0) {
            if (bytes[i] === 60 && bytes[i + 1] === 60) { depth++; i += 2; }
            else if (bytes[i] === 62 && bytes[i + 1] === 62) { depth--; i += 2; }
            else i++;
          }
          args.push(null);
          continue;
        }
        i++;
        while (i < n && bytes[i] !== 62) i++;
        i++;
        args.push(null);
        continue;
      }
      if (c === 91) { // [ array ]
        let depth = 1; i++;
        while (i < n && depth > 0) {
          if (bytes[i] === 40) {
            let sd = 1; i++;
            while (i < n && sd > 0) {
              if (bytes[i] === 92) { i += 2; continue; }
              if (bytes[i] === 40) sd++; else if (bytes[i] === 41) sd--;
              i++;
            }
          } else if (bytes[i] === 91) { depth++; i++; }
          else if (bytes[i] === 93) { depth--; i++; }
          else i++;
        }
        args.push(null);
        continue;
      }
      if (c === 47) { // /Name
        let s = i; i++;
        while (i < n && !isWs(bytes[i]) && !isDelim(bytes[i])) i++;
        let name = '';
        for (let k = s; k < i; k++) name += String.fromCharCode(bytes[k]);
        args.push(name);
        continue;
      }
      if (isDelim(c)) { i++; continue; }

      let s = i;
      while (i < n && !isWs(bytes[i]) && !isDelim(bytes[i])) i++;
      let tok = '';
      for (let k = s; k < i; k++) tok += String.fromCharCode(bytes[k]);

      if (tok === 'BI') {
        // Inline image: skip until ID <ws> ... EI
        while (i < n) {
          if (bytes[i] === 73 && bytes[i + 1] === 68 && (i === 0 || isWs(bytes[i - 1])) && isWs(bytes[i + 2])) {
            i += 3;
            while (i + 2 < n) {
              if (isWs(bytes[i]) && bytes[i + 1] === 69 && bytes[i + 2] === 73 && (i + 3 >= n || isWs(bytes[i + 3]))) {
                i += 3;
                break;
              }
              i++;
            }
            break;
          }
          i++;
        }
        args.length = 0;
        continue;
      }

      if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) {
        args.push(parseFloat(tok));
      } else if (tok === 'true' || tok === 'false' || tok === 'null') {
        args.push(tok);
      } else {
        yield [tok, args.slice()];
        args.length = 0;
      }
    }
  }

  // Classify a PDF ColorSpace object into { family: 'rgb'|'cmyk'|'gray'|'lab'|'spot'|'other', spots: [{name, kind, swatch}] }
  function parseColorSpace(PDFLib, ctx, csObj, depth) {
    const { PDFName, PDFArray, PDFDict, PDFNumber, PDFStream } = PDFLib;
    if (!csObj || depth > 5) return { family: 'other', spots: [] };
    const obj = ctx.lookup(csObj);
    if (obj instanceof PDFName) {
      const s = obj.asString();
      if (s === '/DeviceRGB' || s === '/RGB') return { family: 'rgb', spots: [] };
      if (s === '/DeviceCMYK' || s === '/CMYK') return { family: 'cmyk', spots: [] };
      if (s === '/DeviceGray' || s === '/G') return { family: 'gray', spots: [] };
      return { family: 'other', spots: [] };
    }
    if (!(obj instanceof PDFArray) || obj.size() === 0) return { family: 'other', spots: [] };
    const head = ctx.lookup(obj.get(0));
    if (!(head instanceof PDFName)) return { family: 'other', spots: [] };
    const kind = head.asString();

    if (kind === '/DeviceRGB' || kind === '/CalRGB') return { family: 'rgb', spots: [] };
    if (kind === '/DeviceCMYK') return { family: 'cmyk', spots: [] };
    if (kind === '/DeviceGray' || kind === '/CalGray') return { family: 'gray', spots: [] };
    if (kind === '/Lab') return { family: 'lab', spots: [] };

    if (kind === '/ICCBased' && obj.size() >= 2) {
      const st = ctx.lookup(obj.get(1));
      const dict = st instanceof PDFStream ? st.dict : st instanceof PDFDict ? st : null;
      const nObj = dict ? ctx.lookup(dict.get(PDFName.of('N'))) : null;
      const n = nObj instanceof PDFNumber ? nObj.asNumber() : 0;
      if (n === 3) return { family: 'rgb', spots: [] };
      if (n === 4) return { family: 'cmyk', spots: [] };
      if (n === 1) return { family: 'gray', spots: [] };
      return { family: 'other', spots: [] };
    }

    if (kind === '/Indexed' && obj.size() >= 2) {
      return parseColorSpace(PDFLib, ctx, obj.get(1), depth + 1);
    }

    if (kind === '/Pattern') {
      return obj.size() >= 2 ? parseColorSpace(PDFLib, ctx, obj.get(1), depth + 1) : { family: 'other', spots: [] };
    }

    if (kind === '/Separation' && obj.size() >= 4) {
      const nameObj = ctx.lookup(obj.get(1));
      const name = nameObj instanceof PDFName ? decodePdfName(nameObj.asString()) : '';
      if (!name || name === 'All' || name === 'None') return { family: 'other', spots: [] };
      const spotKind = TECH_SPOT_RE.test(name) ? 'tech' : 'ink';
      const swatch = extractSpotSwatch(PDFLib, ctx, obj.get(2), obj.get(3), name, spotKind);
      return { family: 'spot', spots: [{ name, kind: spotKind, swatch }] };
    }

    if (kind === '/DeviceN' && obj.size() >= 4) {
      const namesArr = ctx.lookup(obj.get(1));
      const spots = [];
      if (namesArr instanceof PDFArray) {
        const proc = new Set(['Cyan', 'Magenta', 'Yellow', 'Black', 'All', 'None']);
        for (let i = 0; i < namesArr.size(); i++) {
          const item = ctx.lookup(namesArr.get(i));
          if (!(item instanceof PDFName)) continue;
          const name = decodePdfName(item.asString());
          if (!name || proc.has(name)) continue;
          const spotKind = TECH_SPOT_RE.test(name) ? 'tech' : 'ink';
          spots.push({ name, kind: spotKind, swatch: fallbackSwatch(name, spotKind) });
        }
      }
      if (spots.length) return { family: 'spot', spots };
      return parseColorSpace(PDFLib, ctx, obj.get(2), depth + 1);
    }

    return { family: 'other', spots: [] };
  }

  function extractSpotSwatch(PDFLib, ctx, altObj, fnObj, name, kind) {
    const { PDFName, PDFDict, PDFArray, PDFNumber, PDFStream } = PDFLib;
    try {
      const fn = ctx.lookup(fnObj);
      const dict = fn instanceof PDFStream ? fn.dict : fn instanceof PDFDict ? fn : null;
      if (!dict) return fallbackSwatch(name, kind);
      const ft = ctx.lookup(dict.get(PDFName.of('FunctionType')));
      if (!(ft instanceof PDFNumber) || ft.asNumber() !== 2) return fallbackSwatch(name, kind);
      const c1 = ctx.lookup(dict.get(PDFName.of('C1')));
      if (!(c1 instanceof PDFArray)) return fallbackSwatch(name, kind);
      const vals = [];
      for (let i = 0; i < c1.size(); i++) {
        const v = ctx.lookup(c1.get(i));
        if (v instanceof PDFNumber) vals.push(v.asNumber());
      }
      const alt = parseColorSpace(PDFLib, ctx, altObj, 1);
      if (alt.family === 'cmyk' && vals.length === 4) return cmykToHex(vals[0], vals[1], vals[2], vals[3]);
      if (alt.family === 'rgb' && vals.length === 3) return rgbToHex(vals[0], vals[1], vals[2]);
      if (alt.family === 'gray' && vals.length === 1) return rgbToHex(vals[0], vals[0], vals[0]);
    } catch (e) { /* fall back */ }
    return fallbackSwatch(name, kind);
  }

  function streamBytes(PDFLib, stream) {
    const { PDFRawStream, decodePDFRawStream } = PDFLib;
    if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode();
    if (typeof stream.getContents === 'function') return stream.getContents();
    return null;
  }

  function pageContentStreams(PDFLib, ctx, page) {
    const { PDFName, PDFArray, PDFStream } = PDFLib;
    const contents = page.node.get(PDFName.of('Contents'));
    if (!contents) return [];
    const resolved = ctx.lookup(contents);
    if (resolved instanceof PDFStream) return [resolved];
    if (resolved instanceof PDFArray) {
      const out = [];
      for (let i = 0; i < resolved.size(); i++) {
        const s = ctx.lookup(resolved.get(i));
        if (s instanceof PDFStream) out.push(s);
      }
      return out;
    }
    return [];
  }

  // Inspect PDF structure (colour spaces, spots, fonts, layers, annotations) + optional pdfjsDoc (resolution, safe zone).
  async function inspectPdf(PDFLib, bytes, pagesInfo, pdfjsDoc, opts) {
    const cfg = Object.assign({}, DEFAULTS, opts || {});
    const { PDFDocument, PDFName, PDFDict, PDFArray, PDFNumber, PDFStream } = PDFLib;
    const N = (s) => PDFName.of(s);

    const doc = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
    const ctx = doc.context;
    const pdfPages = doc.getPages();
    const pageCount = pdfPages.length;

    // Trackers
    let hasCmyk = false, hasRgb = false, hasGray = false, hasLab = false;
    const rgbPages = new Set(), rgbImagePages = new Set(), rgbVectorPages = new Set();
    let colourIncomplete = false;

    // spotMap: name -> { name, kind, pages: Set, swatch, used }
    const spotMap = new Map();
    const recordSpot = (s, pageNum, used) => {
      let e = spotMap.get(s.name);
      if (!e) {
        e = { name: s.name, kind: s.kind, pages: new Set(), swatch: s.swatch, used: false };
        spotMap.set(s.name, e);
      }
      e.pages.add(pageNum);
      if (used) e.used = true;
    };

    // fontMap: key -> { name, pages: Set, embedded, type3 }
    const fontMap = new Map();
    // imageMeta: per-page map of image XObject name -> { pxW, pxH, bpc, isMask, cs }
    const pageImageMeta = [];

    const visitedFormsByPage = new Map();

    function inspectFontDict(fDict, pageNum) {
      if (!(fDict instanceof PDFDict)) return;
      const subtype = ctx.lookup(fDict.get(N('Subtype')));
      const stName = subtype instanceof PDFName ? subtype.asString() : '';
      const base = ctx.lookup(fDict.get(N('BaseFont')));
      const rawName = base instanceof PDFName ? base.asString() : '';
      const name = cleanFontName(rawName) || 'Unnamed font';

      if (stName === '/Type3') {
        const key = 't3:' + name;
        let rec = fontMap.get(key);
        if (!rec) { rec = { name, pages: new Set(), embedded: true, type3: true }; fontMap.set(key, rec); }
        rec.pages.add(pageNum);
        return;
      }

      let desc = ctx.lookup(fDict.get(N('FontDescriptor')));
      if (stName === '/Type0') {
        const descs = ctx.lookup(fDict.get(N('DescendantFonts')));
        if (descs instanceof PDFArray && descs.size() > 0) {
          const cid = ctx.lookup(descs.get(0));
          if (cid instanceof PDFDict) {
            desc = ctx.lookup(cid.get(N('FontDescriptor')));
          }
        }
      }

      const embedded = desc instanceof PDFDict && !!(
        desc.get(N('FontFile')) || desc.get(N('FontFile2')) || desc.get(N('FontFile3'))
      );

      const key = (embedded ? 'e:' : 'u:') + name;
      let rec = fontMap.get(key);
      if (!rec) { rec = { name, pages: new Set(), embedded, type3: false }; fontMap.set(key, rec); }
      rec.pages.add(pageNum);
    }

    function walkResources(res, pageNum, imgMap, csLookup, formDepth, seenRes) {
      if (!(res instanceof PDFDict) || formDepth > 8 || seenRes.has(res)) return;
      seenRes.add(res);

      // ColorSpaces declared in this resource dict
      const csDict = ctx.lookup(res.get(N('ColorSpace')));
      if (csDict instanceof PDFDict) {
        for (const [k, v] of csDict.entries()) {
          const info = parseColorSpace(PDFLib, ctx, v, 0);
          csLookup.set(k.asString(), info);
          for (const sp of info.spots) recordSpot(sp, pageNum, false);
        }
      }

      // Fonts
      const fDict = ctx.lookup(res.get(N('Font')));
      if (fDict instanceof PDFDict) {
        for (const [, v] of fDict.entries()) {
          const f = ctx.lookup(v);
          if (f instanceof PDFDict) inspectFontDict(f, pageNum);
        }
      }

      // XObjects (Images & Forms)
      const xDict = ctx.lookup(res.get(N('XObject')));
      if (xDict instanceof PDFDict) {
        for (const [k, v] of xDict.entries()) {
          const xo = ctx.lookup(v);
          if (!(xo instanceof PDFStream)) continue;
          const st = ctx.lookup(xo.dict.get(N('Subtype')));
          const stName = st instanceof PDFName ? st.asString() : '';
          if (stName === '/Image') {
            const isMask = String(ctx.lookup(xo.dict.get(N('ImageMask')))) === 'true';
            const wObj = ctx.lookup(xo.dict.get(N('Width')));
            const hObj = ctx.lookup(xo.dict.get(N('Height')));
            const bpcObj = ctx.lookup(xo.dict.get(N('BitsPerComponent')));
            const pxW = wObj instanceof PDFNumber ? wObj.asNumber() : 0;
            const pxH = hObj instanceof PDFNumber ? hObj.asNumber() : 0;
            const bpc = bpcObj instanceof PDFNumber ? bpcObj.asNumber() : 8;
            const csInfo = isMask ? { family: 'mask', spots: [] } : parseColorSpace(PDFLib, ctx, xo.dict.get(N('ColorSpace')), 0);
            imgMap.set(k.asString(), { pxW, pxH, bpc, isMask, cs: csInfo });
            for (const sp of csInfo.spots) recordSpot(sp, pageNum, true);
          } else if (stName === '/Form') {
            const subRes = ctx.lookup(xo.dict.get(N('Resources')));
            if (subRes instanceof PDFDict) {
              walkResources(subRes, pageNum, imgMap, csLookup, formDepth + 1, seenRes);
            }
          }
        }
      }
    }

    function recordFamily(fam, pageNum, isImage) {
      if (fam === 'cmyk') hasCmyk = true;
      else if (fam === 'rgb') {
        hasRgb = true;
        rgbPages.add(pageNum);
        if (isImage) rgbImagePages.add(pageNum);
        else rgbVectorPages.add(pageNum);
      } else if (fam === 'gray') hasGray = true;
      else if (fam === 'lab') hasLab = true;
    }

    function scanStream(streams, res, pageNum, budgetRef, depth, seenForms) {
      if (depth > 8) return;
      // Local resource lookup for this stream
      const csDict = res instanceof PDFDict ? ctx.lookup(res.get(N('ColorSpace'))) : null;
      const xDict = res instanceof PDFDict ? ctx.lookup(res.get(N('XObject'))) : null;

      const resolveCS = (name) => {
        if (name === '/DeviceRGB' || name === '/RGB') return { family: 'rgb', spots: [] };
        if (name === '/DeviceCMYK' || name === '/CMYK') return { family: 'cmyk', spots: [] };
        if (name === '/DeviceGray' || name === '/G') return { family: 'gray', spots: [] };
        if (csDict instanceof PDFDict) {
          const raw = csDict.get(N(name.startsWith('/') ? name.slice(1) : name));
          if (raw) return parseColorSpace(PDFLib, ctx, raw, 0);
        }
        return { family: 'other', spots: [] };
      };

      let fillCS = { family: 'gray', spots: [] };
      let strokeCS = { family: 'gray', spots: [] };
      const stack = [];

      const paint = (cs) => {
        recordFamily(cs.family, pageNum, false);
        for (const sp of cs.spots) recordSpot(sp, pageNum, true);
      };

      for (const st of streams) {
        let data;
        try { data = streamBytes(PDFLib, st); } catch (e) { colourIncomplete = true; continue; }
        if (!data || data.length > 3 * 1024 * 1024) { colourIncomplete = true; continue; }
        for (const [op, args] of tokenize(data)) {
          if (--budgetRef.left < 0) { colourIncomplete = true; return; }
          switch (op) {
            case 'q': stack.push([fillCS, strokeCS]); break;
            case 'Q': if (stack.length) [fillCS, strokeCS] = stack.pop(); break;
            case 'rg': fillCS = { family: 'rgb', spots: [] }; break;
            case 'RG': strokeCS = { family: 'rgb', spots: [] }; break;
            case 'k': fillCS = { family: 'cmyk', spots: [] }; break;
            case 'K': strokeCS = { family: 'cmyk', spots: [] }; break;
            case 'g': fillCS = { family: 'gray', spots: [] }; break;
            case 'G': strokeCS = { family: 'gray', spots: [] }; break;
            case 'cs': if (typeof args[0] === 'string') fillCS = resolveCS(args[0]); break;
            case 'CS': if (typeof args[0] === 'string') strokeCS = resolveCS(args[0]); break;
            case 'f': case 'F': case 'f*': case 'Tj': case 'TJ': case "'": case '"':
              paint(fillCS); break;
            case 'S': case 's':
              paint(strokeCS); break;
            case 'B': case 'B*': case 'b': case 'b*':
              paint(fillCS); paint(strokeCS); break;
            case 'Do': {
              const name = typeof args[0] === 'string' ? args[0] : null;
              if (!name || !(xDict instanceof PDFDict)) break;
              const xo = ctx.lookup(xDict.get(N(name.slice(1))));
              if (!(xo instanceof PDFStream)) break;
              const sub = ctx.lookup(xo.dict.get(N('Subtype')));
              const subName = sub instanceof PDFName ? sub.asString() : '';
              if (subName === '/Image') {
                const isMask = String(ctx.lookup(xo.dict.get(N('ImageMask')))) === 'true';
                if (isMask) paint(fillCS);
                else {
                  const info = parseColorSpace(PDFLib, ctx, xo.dict.get(N('ColorSpace')), 0);
                  recordFamily(info.family, pageNum, true);
                  for (const sp of info.spots) recordSpot(sp, pageNum, true);
                }
              } else if (subName === '/Form' && !seenForms.has(xo)) {
                seenForms.add(xo);
                const subRes = ctx.lookup(xo.dict.get(N('Resources'))) || res;
                scanStream([xo], subRes, pageNum, budgetRef, depth + 1, seenForms);
                seenForms.delete(xo);
              }
              break;
            }
          }
        }
      }
    }

    // Annotations
    let annotCount = 0;
    const annotPages = new Set();

    // Per-page pdf-lib inspection
    for (let i = 0; i < pageCount; i++) {
      const page = pdfPages[i];
      const pageNum = i + 1;
      const res = ctx.lookup(page.node.get(N('Resources')));
      const imgMap = new Map();
      const csLookup = new Map();
      const seenRes = new Set();
      if (res instanceof PDFDict) walkResources(res, pageNum, imgMap, csLookup, 0, seenRes);
      pageImageMeta.push(imgMap);

      const streams = pageContentStreams(PDFLib, ctx, page);
      const budget = { left: 150000 };
      scanStream(streams, res, pageNum, budget, 0, new Set());

      // Fallback: if stream scan was incomplete, count declared image colour spaces
      if (colourIncomplete) {
        for (const meta of imgMap.values()) {
          if (!meta.isMask) recordFamily(meta.cs.family, pageNum, true);
        }
      }

      // Printable / visible non-Link annotations
      const annots = ctx.lookup(page.node.get(N('Annots')));
      if (annots instanceof PDFArray) {
        for (let a = 0; a < annots.size(); a++) {
          const an = ctx.lookup(annots.get(a));
          if (!(an instanceof PDFDict)) continue;
          const st = ctx.lookup(an.get(N('Subtype')));
          const stName = st instanceof PDFName ? st.asString() : '';
          if (stName === '/Link' || stName === '/Popup') continue;
          const rObj = ctx.lookup(an.get(N('Rect')));
          if (rObj instanceof PDFArray && rObj.size() === 4) {
            const nums = [0, 1, 2, 3].map((k) => { const v = ctx.lookup(rObj.get(k)); return v instanceof PDFNumber ? v.asNumber() : 0; });
            if (Math.abs(nums[2] - nums[0]) < 0.5 || Math.abs(nums[3] - nums[1]) < 0.5) continue;
          }
          annotCount++;
          annotPages.add(pageNum);
        }
      }
    }

    // Layers (OCGs)
    const hiddenLayers = [];
    let totalLayers = 0;
    const ocp = ctx.lookup(doc.catalog.get(N('OCProperties')));
    if (ocp instanceof PDFDict) {
      const ocgs = ctx.lookup(ocp.get(N('OCGs')));
      const dCfg = ctx.lookup(ocp.get(N('D')));
      const offArr = dCfg instanceof PDFDict ? ctx.lookup(dCfg.get(N('OFF'))) : null;
      const offSet = new Set();
      if (offArr instanceof PDFArray) {
        for (let i = 0; i < offArr.size(); i++) offSet.add(ctx.lookup(offArr.get(i)));
      }
      if (ocgs instanceof PDFArray) {
        totalLayers = ocgs.size();
        for (let i = 0; i < ocgs.size(); i++) {
          const g = ctx.lookup(ocgs.get(i));
          if (g instanceof PDFDict && offSet.has(g)) {
            const nm = ctx.lookup(g.get(N('Name')));
            hiddenLayers.push(nm && typeof nm.decodeText === 'function' ? nm.decodeText() : 'Unnamed layer');
          }
        }
      }
    }

    // Optional pdfjs-dist pass: effective image PPI + safe-zone text proximity
    let imageCount = 0;
    let lowestPpi = null;
    const lowRes = [];
    const safeHits = [];

    if (pdfjsDoc) {
      const OPS = (pdfjsDoc._ops) || {
        save: 10, restore: 11, transform: 12,
        paintImageXObject: 85, paintInlineImageXObject: 86, paintImageXObjectRepeat: 88,
      };
      const safePt = cfg.safeZoneMm * MM;

      for (let i = 0; i < pageCount; i++) {
        let pjsPage;
        try { pjsPage = await pdfjsDoc.getPage(i + 1); } catch (e) { continue; }

        const pInfo = pagesInfo && pagesInfo[Math.min(i, pagesInfo.length - 1)];
        const pageBox = pjsPage.view || [0, 0, 0, 0]; // [x0, y0, x1, y1]
        const userUnit = pjsPage.userUnit || 1;

        // 1) Effective image PPI from operator list
        try {
          const opList = await pjsPage.getOperatorList();
          const fnArray = opList.fnArray;
          const argsArray = opList.argsArray;
          let ctm = [1, 0, 0, 1, 0, 0];
          const stack = [];
          const seenAtPage = new Set();

          for (let k = 0; k < fnArray.length; k++) {
            const fn = fnArray[k];
            const a = argsArray[k];
            if (fn === OPS.save) {
              stack.push(ctm);
            } else if (fn === OPS.restore) {
              if (stack.length) ctm = stack.pop();
            } else if (fn === OPS.transform && a && a.length === 6) {
              ctm = mul(a, ctm);
            } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageXObjectRepeat) {
              let pxW = 0, pxH = 0, isLineArt = false;
              if (fn === OPS.paintInlineImageXObject && a && a[0]) {
                pxW = a[0].width || 0;
                pxH = a[0].height || 0;
              } else if (a) {
                pxW = a[1] || 0;
                pxH = a[2] || 0;
                // Try matching against pdf-lib metadata for 1-bit line art detection
                if (typeof a[0] === 'string') {
                  const rawName = '/' + a[0].replace(/^img_p\d+_/, '');
                  const meta = pageImageMeta[i] && pageImageMeta[i].get(rawName);
                  if (meta && meta.bpc === 1) isLineArt = true;
                }
              }
              // Skip 1x1 or 1xN gradient/spacer images
              if (pxW <= 2 || pxH <= 2) continue;

              const placedW = Math.hypot(ctm[0], ctm[1]) * userUnit;
              const placedH = Math.hypot(ctm[2], ctm[3]) * userUnit;
              if (placedW < 2 || placedH < 2) continue;

              const r = unitSquareRect(ctm);
              // Skip images completely outside the visible page box
              if (r[2] < pageBox[0] || r[0] > pageBox[2] || r[3] < pageBox[1] || r[1] > pageBox[3]) continue;

              const ppiX = (pxW / placedW) * 72;
              const ppiY = (pxH / placedH) * 72;
              const ppi = Math.round(Math.min(ppiX, ppiY));
              if (!Number.isFinite(ppi) || ppi <= 0) continue;

              imageCount++;
              if (lowestPpi === null || ppi < lowestPpi) lowestPpi = ppi;

              const failLim = isLineArt ? cfg.lineArtPpiFail : cfg.minPpiFail;
              const warnLim = isLineArt ? cfg.lineArtPpiWarn : cfg.minPpiWarn;
              if (ppi < warnLim - PPI_TOL) {
                const key = `${Math.round(r[0])},${Math.round(r[1])},${Math.round(r[2])},${Math.round(r[3])},${ppi}`;
                if (!seenAtPage.has(key)) {
                  seenAtPage.add(key);
                  lowRes.push({
                    page: i,
                    ppi,
                    pxW,
                    pxH,
                    placedWMm: placedW / MM,
                    placedHMm: placedH / MM,
                    isLineArt,
                    level: ppi < failLim - PPI_TOL ? 'bad' : 'warn',
                    rect: r,
                  });
                }
              }
            }
          }
        } catch (e) { /* skip page op list failure */ }

        // 2) Safe zone: text inside trim within safeZoneMm of any trim edge
        if (safePt > 0 && pInfo && pInfo.srcTrim) {
          try {
            const [tx0, ty0, tx1, ty1] = pInfo.srcTrim;
            const tc = await pjsPage.getTextContent();
            for (const item of tc.items) {
              if (!item.str || !item.str.trim()) continue;
              const m = item.transform;
              if (!m || m.length < 6) continue;
              const w = item.width || 0;
              const h = item.height || Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]);
              if (w < 0.5 && h < 0.5) continue;
              // Compute text bounding box in PDF page space
              const ux = Math.hypot(m[0], m[1]) || 1;
              const dx = (m[0] / ux) * w, dy = (m[1] / ux) * w;
              const vx = Math.hypot(m[2], m[3]) || 1;
              const hx = (m[2] / vx) * h, hy = (m[3] / vx) * h;
              const x = m[4], y = m[5];
              const xs = [x, x + dx, x + hx, x + dx + hx];
              const ys = [y, y + dy, y + hy, y + dy + hy];
              const bx0 = Math.min(...xs), bx1 = Math.max(...xs);
              const by0 = Math.min(...ys), by1 = Math.max(...ys);

              // Ignore text completely outside the trim (slug / crop mark labels)
              if (bx1 <= tx0 + 0.5 || bx0 >= tx1 - 0.5 || by1 <= ty0 + 0.5 || by0 >= ty1 - 0.5) continue;

              const dLeft = bx0 - tx0;
              const dRight = tx1 - bx1;
              const dBottom = by0 - ty0;
              const dTop = ty1 - by1;
              const minDist = Math.min(dLeft, dRight, dBottom, dTop);

              if (minDist < safePt - 0.3) {
                const edge = minDist === dLeft ? 'left' : minDist === dRight ? 'right' : minDist === dBottom ? 'bottom' : 'top';
                safeHits.push({
                  page: i,
                  edge,
                  distMm: Math.max(0, minDist / MM),
                  text: item.str.trim().slice(0, 40),
                  rect: [bx0, by0, bx1, by1],
                });
              }
            }
          } catch (e) { /* skip text extraction failure */ }
        }
      }
    } else {
      // Without pdfjsDoc, still count images found via pdf-lib resources
      for (const m of pageImageMeta) imageCount += m.size;
    }

    // Sort lowRes worst PPI first
    lowRes.sort((a, b) => a.ppi - b.ppi);

    // Finalise colour mode
    let mode = 'unknown';
    if (hasRgb && hasCmyk) mode = 'mixed';
    else if (hasRgb) mode = 'rgb';
    else if (hasCmyk) mode = 'cmyk';
    else if (hasLab) mode = 'mixed';
    else if (spotMap.size > 0 && !hasGray) mode = 'spot';
    else if (hasGray) mode = 'gray';

    // Finalise spots (prefer used spots, sort ink before tech)
    const spots = Array.from(spotMap.values())
      .map((s) => ({
        name: s.name,
        kind: s.kind,
        pages: Array.from(s.pages).sort((a, b) => a - b),
        swatch: s.swatch,
        used: s.used,
      }))
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'ink' ? -1 : 1));

    // Finalise fonts
    const unembedded = [];
    const type3 = [];
    for (const f of fontMap.values()) {
      const pages = Array.from(f.pages).sort((a, b) => a - b);
      if (f.type3) type3.push({ name: f.name, pages });
      else if (!f.embedded) unembedded.push({ name: f.name, pages });
    }
    unembedded.sort((a, b) => a.name.localeCompare(b.name));

    return {
      kind: 'pdf',
      pageCount,
      colour: {
        mode,
        hasCmyk,
        hasRgb,
        hasGray,
        hasLab,
        rgbPages: Array.from(rgbPages).sort((a, b) => a - b),
        rgbImagePages: Array.from(rgbImagePages).sort((a, b) => a - b),
        rgbVectorPages: Array.from(rgbVectorPages).sort((a, b) => a - b),
        incomplete: colourIncomplete,
      },
      spots,
      images: {
        count: imageCount,
        lowestPpi,
        lowRes,
      },
      fonts: {
        total: fontMap.size,
        unembedded,
        type3,
      },
      safeZone: {
        mm: cfg.safeZoneMm,
        hits: safeHits,
      },
      layers: {
        total: totalLayers,
        hidden: hiddenLayers,
      },
      annotations: {
        count: annotCount,
        pages: Array.from(annotPages).sort((a, b) => a - b),
      },
    };
  }

  // Inspect standalone JPG or PNG image uploads.
  function inspectImage(bytes, kind, pagesInfo, opts) {
    const cfg = Object.assign({}, DEFAULTS, opts || {});
    let pxW = 0, pxH = 0, mode = 'rgb';

    if (kind === 'png' && bytes.length >= 26) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      pxW = view.getUint32(16, false);
      pxH = view.getUint32(20, false);
      const colorType = bytes[25];
      mode = (colorType === 0 || colorType === 4) ? 'gray' : 'rgb';
    } else if (kind === 'jpg' && bytes.length >= 4) {
      let i = 2;
      while (i + 3 < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue; }
        const m = bytes[i + 1];
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
        const len = (bytes[i + 2] << 8) | bytes[i + 3];
        if (m === 0xda || m === 0xd9) break;
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          pxH = (bytes[i + 5] << 8) | bytes[i + 6];
          pxW = (bytes[i + 7] << 8) | bytes[i + 8];
          const comps = bytes[i + 9];
          mode = comps === 4 ? 'cmyk' : comps === 1 ? 'gray' : 'rgb';
          break;
        }
        i += 2 + len;
      }
    }

    const p0 = pagesInfo && pagesInfo[0];
    const wMm = p0 ? (p0.srcSizeMm ? p0.srcSizeMm[0] : p0.wMm) : 0;
    const hMm = p0 ? (p0.srcSizeMm ? p0.srcSizeMm[1] : p0.hMm) : 0;
    let ppi = null;
    const lowRes = [];
    if (pxW > 0 && pxH > 0 && wMm > 0 && hMm > 0) {
      ppi = Math.round(Math.min(pxW / (wMm / 25.4), pxH / (hMm / 25.4)));
      if (ppi < cfg.minPpiWarn - PPI_TOL) {
        lowRes.push({
          page: 0,
          ppi,
          pxW,
          pxH,
          placedWMm: wMm,
          placedHMm: hMm,
          isLineArt: false,
          level: ppi < cfg.minPpiFail - PPI_TOL ? 'bad' : 'warn',
          rect: null,
        });
      }
    }

    return {
      kind,
      pageCount: 1,
      colour: {
        mode,
        hasCmyk: mode === 'cmyk',
        hasRgb: mode === 'rgb',
        hasGray: mode === 'gray',
        hasLab: false,
        rgbPages: mode === 'rgb' ? [1] : [],
        rgbImagePages: mode === 'rgb' ? [1] : [],
        rgbVectorPages: [],
        incomplete: false,
      },
      spots: [],
      images: {
        count: 1,
        lowestPpi: ppi,
        lowRes,
      },
      fonts: { total: 0, unembedded: [], type3: [] },
      safeZone: { mm: cfg.safeZoneMm, hits: [] },
      layers: { total: 0, hidden: [] },
      annotations: { count: 0, pages: [] },
    };
  }

  // Format a list of 1-based page numbers into compact ranges, e.g. [1,2,3,5] -> "p. 1–3, 5"
  function formatPages(nums) {
    if (!nums || !nums.length) return '';
    const sorted = Array.from(new Set(nums)).sort((a, b) => a - b);
    const out = [];
    let s = sorted[0], e = s;
    for (let i = 1; i <= sorted.length; i++) {
      if (sorted[i] === e + 1) { e = sorted[i]; continue; }
      out.push(s === e ? String(s) : `${s}–${e}`);
      s = e = sorted[i];
    }
    return (sorted.length > 1 ? 'pp. ' : 'p. ') + out.join(', ');
  }

  // Build a plain-English summary for pasting into an email or job ticket.
  function buildSummary(fileName, verdictText, sizeText, checks) {
    const lines = [
      `Artwork check: ${fileName}`,
      `Result: ${verdictText}`,
    ];
    if (sizeText) lines.push(`Finished size: ${sizeText}`);
    lines.push('');
    const icon = { ok: '[OK]', warn: '[CHECK]', bad: '[ISSUE]', info: '[INFO]' };
    for (const c of checks) {
      const head = `${icon[c.level] || '-'} ${c.label}: ${c.title}`;
      lines.push(c.text ? `${head} — ${c.text}` : head);
    }
    return lines.join('\n');
  }

  // Calculate how many ups fit on a landscape SRA3 sheet (450 x 320 mm) with edge margin, bleed and gutter.
  // Outer edges get full bleed; adjacent items have `gutter` mm between trim edges (inner bleed clipped to gutter / 2).
  // Tries both upright and 90-degree rotated placements and picks the highest count.
  function calcSra3Layout(wMm, hMm, bleedMm, marginMm, gutterMm) {
    const sheetW = 450, sheetH = 320;
    const margin = Number.isFinite(marginMm) ? marginMm : 5;
    const bleed = Number.isFinite(bleedMm) ? Math.max(0, bleedMm) : 3;
    const gutter = Number.isFinite(gutterMm) ? Math.max(0, gutterMm) : 3;
    const usableW = sheetW - 2 * margin;
    const usableH = sheetH - 2 * margin;

    if (!Number.isFinite(wMm) || !Number.isFinite(hMm) || wMm <= 0 || hMm <= 0) {
      return { fits: false, ups: 0, cols: 0, rows: 0, rotated: false, sheetW, sheetH, margin, bleed, gutter, totalW: 0, totalH: 0, trimW: 0, trimH: 0, fitsWithoutBleed: false };
    }

    const tryOrient = (tw, th, rotated) => {
      if (tw + 2 * bleed > usableW + 0.05 || th + 2 * bleed > usableH + 0.05) {
        return { cols: 0, rows: 0, ups: 0, rotated, trimW: tw, trimH: th, totalW: 0, totalH: 0 };
      }
      const cols = Math.max(1, Math.floor((usableW - 2 * bleed + gutter + 0.05) / (tw + gutter)));
      const rows = Math.max(1, Math.floor((usableH - 2 * bleed + gutter + 0.05) / (th + gutter)));
      const totalW = cols * tw + (cols - 1) * gutter + 2 * bleed;
      const totalH = rows * th + (rows - 1) * gutter + 2 * bleed;
      return { cols, rows, ups: cols * rows, rotated, trimW: tw, trimH: th, totalW, totalH };
    };

    const a = tryOrient(wMm, hMm, false);
    const b = tryOrient(hMm, wMm, true);
    const best = b.ups > a.ups ? b : a;

    const fitsWithoutBleed =
      (wMm <= usableW + 0.05 && hMm <= usableH + 0.05) ||
      (hMm <= usableW + 0.05 && wMm <= usableH + 0.05);

    return Object.assign(best, {
      fits: best.ups > 0,
      sheetW,
      sheetH,
      margin,
      bleed,
      gutter,
      usableW,
      usableH,
      fitsWithoutBleed,
    });
  }

  // Detect baked-in (rasterised) corner crop marks from an RGBA pixel buffer (e.g. JPG, PNG or flattened PDF).
  // Conservative: requires thin isolated dark lines in the 4 outer corners forming a clean, unambiguous trim box.
  // Returns { x0, y0, x1, y1, wMm, hMm, score } in top-left PDF points, or null if none found.
  function detectRasterCropMarks(rgba, pxW, pxH, wPt, hPt) {
    if (!rgba || pxW < 40 || pxH < 40 || !wPt || !hPt) return null;
    const sx = wPt / pxW, sy = hPt / pxH;
    const pxPerPt = Math.min(pxW / wPt, pxH / hPt);
    const maxThickPx = Math.max(2, Math.min(8, Math.ceil(2.2 * pxPerPt)));
    const minLenPx = Math.max(5, Math.floor(2.2 * MM * pxPerPt));
    const maxLenPx = Math.ceil(28 * MM * pxPerPt);
    const bandW = Math.min(Math.floor(pxW * 0.24), Math.ceil(45 * MM * pxPerPt));
    const bandH = Math.min(Math.floor(pxH * 0.24), Math.ceil(45 * MM * pxPerPt));
    if (bandW < 8 || bandH < 8) return null;

    // Luminance composited over white
    const lum = (x, y) => {
      const idx = (y * pxW + x) * 4;
      const a = rgba[idx + 3] / 255;
      const r = rgba[idx] * a + 255 * (1 - a);
      const g = rgba[idx + 1] * a + 255 * (1 - a);
      const b = rgba[idx + 2] * a + 255 * (1 - a);
      return 0.299 * r + 0.587 * g + 0.114 * b;
    };
    const isDark = (x, y) => lum(x, y) < 205;
    const isLight = (x, y) => lum(x, y) > 215;

    // Find thin isolated vertical dark runs in [xMin..xMax) x [yMin..yMax)
    function findVertRuns(xMin, xMax, yMin, yMax) {
      // Mark pixels that belong to a thin horizontal dark span (width 1..maxThickPx) flanked by light
      const hits = new Map(); // centerX2 (2*cx) -> array of y
      const pad = Math.max(2, Math.ceil(1.2 * pxPerPt));
      for (let y = yMin; y < yMax; y++) {
        let x = xMin;
        while (x < xMax) {
          if (!isDark(x, y)) { x++; continue; }
          const s = x;
          while (x < xMax && isDark(x, y) && x - s <= maxThickPx + 1) x++;
          const thick = x - s;
          if (thick >= 1 && thick <= maxThickPx) {
            const lx = Math.max(0, s - pad), rx = Math.min(pxW - 1, x - 1 + pad);
            if (isLight(lx, y) && isLight(rx, y)) {
              const cx2 = s + (x - 1);
              let arr = hits.get(cx2);
              if (!arr) { arr = []; hits.set(cx2, arr); }
              arr.push(y);
            }
          }
        }
      }
      // Merge nearby x columns (within 1.5 px) and extract continuous vertical runs
      const keys = Array.from(hits.keys()).sort((a, b) => a - b);
      const used = new Set();
      const runs = [];
      for (const k of keys) {
        if (used.has(k)) continue;
        const ys = new Set();
        let sumX = 0, cnt = 0;
        for (let dk = 0; dk <= 2; dk++) {
          if (hits.has(k + dk) && !used.has(k + dk)) {
            used.add(k + dk);
            for (const y of hits.get(k + dk)) { ys.add(y); sumX += (k + dk) / 2; cnt++; }
          }
        }
        const sorted = Array.from(ys).sort((a, b) => a - b);
        let rs = sorted[0], re = rs;
        for (let i = 1; i <= sorted.length; i++) {
          if (i < sorted.length && sorted[i] <= re + 2) { re = sorted[i]; continue; }
          const len = re - rs + 1;
          if (len >= minLenPx && len <= maxLenPx) {
            runs.push({ pos: (sumX / cnt) * sx, a: rs * sy, b: re * sy, len: len * sy });
          }
          rs = re = sorted[i];
        }
      }
      return runs;
    }

    // Find thin isolated horizontal dark runs in [xMin..xMax) x [yMin..yMax)
    function findHorizRuns(xMin, xMax, yMin, yMax) {
      const hits = new Map(); // centerY2 -> array of x
      const pad = Math.max(2, Math.ceil(1.2 * pxPerPt));
      for (let x = xMin; x < xMax; x++) {
        let y = yMin;
        while (y < yMax) {
          if (!isDark(x, y)) { y++; continue; }
          const s = y;
          while (y < yMax && isDark(x, y) && y - s <= maxThickPx + 1) y++;
          const thick = y - s;
          if (thick >= 1 && thick <= maxThickPx) {
            const ty = Math.max(0, s - pad), by = Math.min(pxH - 1, y - 1 + pad);
            if (isLight(x, ty) && isLight(x, by)) {
              const cy2 = s + (y - 1);
              let arr = hits.get(cy2);
              if (!arr) { arr = []; hits.set(cy2, arr); }
              arr.push(x);
            }
          }
        }
      }
      const keys = Array.from(hits.keys()).sort((a, b) => a - b);
      const used = new Set();
      const runs = [];
      for (const k of keys) {
        if (used.has(k)) continue;
        const xs = new Set();
        let sumY = 0, cnt = 0;
        for (let dk = 0; dk <= 2; dk++) {
          if (hits.has(k + dk) && !used.has(k + dk)) {
            used.add(k + dk);
            for (const x of hits.get(k + dk)) { xs.add(x); sumY += (k + dk) / 2; cnt++; }
          }
        }
        const sorted = Array.from(xs).sort((a, b) => a - b);
        let rs = sorted[0], re = rs;
        for (let i = 1; i <= sorted.length; i++) {
          if (i < sorted.length && sorted[i] <= re + 2) { re = sorted[i]; continue; }
          const len = re - rs + 1;
          if (len >= minLenPx && len <= maxLenPx) {
            runs.push({ pos: (sumY / cnt) * sy, a: rs * sx, b: re * sx, len: len * sx });
          }
          rs = re = sorted[i];
        }
      }
      return runs;
    }

    const vTL = findVertRuns(2, bandW, 1, bandH);
    const vTR = findVertRuns(pxW - bandW, pxW - 2, 1, bandH);
    const vBL = findVertRuns(2, bandW, pxH - bandH, pxH - 1);
    const vBR = findVertRuns(pxW - bandW, pxW - 2, pxH - bandH, pxH - 1);

    const hTL = findHorizRuns(1, bandW, 2, bandH);
    const hTR = findHorizRuns(pxW - bandW, pxW - 1, 2, bandH);
    const hBL = findHorizRuns(1, bandW, pxH - bandH, pxH - 2);
    const hBR = findHorizRuns(pxW - bandW, pxW - 1, pxH - bandH, pxH - 2);

    const tol = Math.max(1.5, 2.0 * Math.max(sx, sy));
    const pairAxis = (listA, listB) => {
      const pairs = [];
      for (const a of listA) {
        for (const b of listB) {
          if (Math.abs(a.pos - b.pos) <= tol) {
            pairs.push({ pos: (a.pos + b.pos) / 2, a, b });
          }
        }
      }
      return pairs;
    };

    const lefts = pairAxis(vTL, vBL);
    const rights = pairAxis(vTR, vBR);
    const tops = pairAxis(hTL, hTR);
    const bottoms = pairAxis(hBL, hBR);
    if (!lefts.length || !rights.length || !tops.length || !bottoms.length) return null;

    const minMargin = 2 * MM;
    const candidates = [];
    for (const L of lefts) {
      if (L.pos < minMargin) continue;
      for (const R of rights) {
        if (wPt - R.pos < minMargin) continue;
        const tw = R.pos - L.pos;
        if (tw < wPt * 0.45) continue;
        for (const T of tops) {
          if (T.pos < minMargin) continue;
          // Vertical top marks must sit strictly above (or touching) top trim
          if (L.a.b > T.pos + tol || R.a.b > T.pos + tol) continue;
          // Horizontal top marks must sit outside left/right trim
          if (T.a.b > L.pos + tol || T.b.a < R.pos - tol) continue;
          for (const B of bottoms) {
            if (hPt - B.pos < minMargin) continue;
            const th = B.pos - T.pos;
            if (th < hPt * 0.45) continue;
            // Vertical bottom marks must sit below bottom trim
            if (L.b.a < B.pos - tol || R.b.a < B.pos - tol) continue;
            // Horizontal bottom marks must sit outside left/right trim
            if (B.a.b > L.pos + tol || B.b.a < R.pos - tol) continue;

            // Check margin symmetry OR even mark standoff offsets (allows slug bar at bottom)
            const mL = L.pos, mR = wPt - R.pos, mT = T.pos, mB = hPt - B.pos;
            const sym = Math.abs(mL - mR) <= 4 * MM && Math.abs(mT - mB) <= 4 * MM;
            const offs = [
              T.pos - L.a.b, T.pos - R.a.b,
              L.b.a - B.pos, R.b.a - B.pos,
              L.pos - T.a.b, T.b.a - R.pos,
              L.pos - B.a.b, B.b.a - R.pos,
            ];
            const minOff = Math.min(...offs), maxOff = Math.max(...offs);
            const evenOff = minOff >= -tol && (maxOff - minOff) <= 3 * MM;
            if (!sym && !evenOff) continue;

            candidates.push({
              x0: L.pos, y0: T.pos, x1: R.pos, y1: B.pos,
              wMm: tw / MM, hMm: th / MM,
              area: tw * th,
              score: 8,
            });
          }
        }
      }
    }

    if (!candidates.length) return null;
    // Prefer the innermost valid trim rectangle (when both trim marks and outer bleed marks exist)
    candidates.sort((a, b) => a.area - b.area);
    const best = candidates[0];
    return {
      x0: best.x0, y0: best.y0, x1: best.x1, y1: best.y1,
      wMm: best.wMm, hMm: best.hMm,
      score: best.score,
    };
  }

  const api = {
    DEFAULTS,
    inspectPdf,
    inspectImage,
    calcSra3Layout,
    detectRasterCropMarks,
    formatPages,
    buildSummary,
    decodePdfName,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.QuickPreflight = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
