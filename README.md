# QuickCheck

A single offline web page for a quick look at customer artwork before it goes to production.
Built for sales reps; forked from [Bleedline](https://github.com/mylandurray/bleedline) and uses its bleed engine.

Drop in a PDF, JPG or PNG and you get:

- **Preview** of the artwork as supplied, with trim and bleed guides. A two-page file shows front and back side by side.
- **Trimmed** view: the artwork cut down to its finish size.
- **Booklet** view: trimmed pages as reader's spreads, with any pages a booklet is short of shown as blanks. The cover can be shown as a spread (back and front together).
- **Checks**: finish size (and where it came from), whether there's enough bleed, and whether the page count
  works for saddle stitch (a multiple of 4).
- **Fix**: a button on the Bleed check that marks the file to be saved with bleed and trim marks (as `name_bleed.pdf`).
  Stays vector; page content, fonts and images are copied unchanged.
- **Save jobs to Print Server**: asks for a job number and saves every file into that job's folder on the print
  server, making the folder if it isn't there. The jobs folder is picked once and remembered.

It runs entirely in the browser: no install or internet is needed, and files only go to the folder you save them in.

## Use

Copy `QuickCheck.html` to a PC or shared drive and double-click it (Chrome or Edge).
Full instructions are in the page under **? Help** (or press F1).

## Build

`QuickCheck.html` is generated; edit `src/` and rebuild:

```
npm install
npm run build
```

`build.mjs` inlines `pdf-lib` (writes the PDF), `pdfjs-dist` (draws the preview) and `src/bleed.js` (the bleed
engine) into `src/index.html` to produce the one-file `QuickCheck.html`. `index.html` just redirects to it.

`npm test` runs the engine's unit tests. `npm run check-samples` renders the PDFs in `test/samples/` (not in git)
before and after with Ghostscript and reports any pixel differences inside the trim; it prints install instructions
if Ghostscript is missing.

## Bleed engine

`src/bleed.js` comes from Bleedline. The `upstream` remote points there (fetch only), so engine fixes can be
merged in with `git fetch upstream` and `git merge upstream/main`.
