# Sales-QuickCheck

A one-page web app for a quick look at customer artwork before it goes to production, which then saves the
checked files to a folder on the PC.
Built for sales reps; forked from [Bleedline](https://github.com/mylandurray/bleedline) and uses its bleed engine.

Drop in a PDF, JPG or PNG and you get:

- **Preview** of the artwork as supplied, with trim and bleed guides; after Fix it shows the added bleed and trim marks. A two-page file shows front and back side by side.
- **Trimmed** view: the artwork cut down to its finish size.
- **Booklet** view: trimmed pages as reader's spreads, with any pages a booklet is short of shown as blanks. The cover can be shown as a spread (back and front together).
- **Checks**:
  - **Finished size** (and where it came from, plus mixed page sizes or files that look like standard sizes plus bleed).
  - **Bleed**: whether there's enough bleed on all sides, with **Fix** to add bleed and trim marks.
  - **Resolution**: effective image PPI at printed size (red under 150 ppi, amber under 200 ppi), clickable to highlight low-res images on the preview.
  - **Colour**: detects CMYK, RGB, mixed (CMYK + RGB), or greyscale, listing affected pages.
  - **Spot colours**: lists Pantone/ink spots and finishing/cut spots (e.g. `CutContour`, `SpotUV`, `White`, `Foil`) with colour swatches.
  - **Fonts**: flags unembedded fonts and Type 3 fonts.
  - **Safe zone**: warns when text sits within 3 mm of the cut line, clickable to highlight on the preview.
  - **Pages**: checks saddle-stitch page count (multiple of 4), plus warnings for hidden layers and customer annotations/comments.
- **Copy summary**: copies a plain-English report to the clipboard for an email or job ticket.
- **Fix**: a button on the Bleed check that marks the file to be saved with bleed and trim marks (as `name_bleed.pdf`).
  Stays vector; page content, fonts and images are copied unchanged.
- **Save to Folder**: pick a folder on the PC and every file is saved into it. Chrome and Edge show a folder
  picker when the page is opened as a file or over https; anywhere else the files go to Downloads.

Checking, fixing and saving run entirely in the browser. Nothing leaves the PC.

## Use

Double-click `QuickCheck.html`, or open it from the address of a machine running the service, e.g.
`http://macmini.local:8080`. Full instructions are in the page under **? Help** (or press F1).

## Run the service

For now the page saves to a folder on the PC and doesn't use the service's save API; the service still serves
the page, and saving to the print server is still in `server.mjs` for when it is switched back on.

`server.mjs` serves the page and writes uploaded files into the jobs folder. It needs Node 18 or newer and
nothing else: copy `server.mjs` and `QuickCheck.html` to an always-on machine that has the print share mounted.

```
JOBS_DIR=/Volumes/Print/Jobs PORT=8080 node server.mjs
```

- `JOBS_DIR` is the folder the job folders go in. If it isn't there (the share has dropped), saves are refused
  with a message and nothing is written to the machine's own disk.
- `PORT` defaults to 8080.
- There is no login: anyone who can reach the address can save into `JOBS_DIR`. Keep it on the office network.

To start it at boot on macOS, save this as `~/Library/LaunchAgents/com.quickcheck.plist` with your own paths
(`which node` gives Node's), then run `launchctl load ~/Library/LaunchAgents/com.quickcheck.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.quickcheck</string>
  <key>ProgramArguments</key><array>
    <string>/usr/local/bin/node</string><string>/Users/you/QuickCheck/server.mjs</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>JOBS_DIR</key><string>/Volumes/Print/Jobs</string>
    <key>PORT</key><string>8080</string>
  </dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/quickcheck.log</string>
  <key>StandardErrorPath</key><string>/tmp/quickcheck.log</string>
</dict></plist>
```

A LaunchAgent runs when that user is logged in, so turn on automatic login, and add the print share to the
user's Login Items so it mounts by itself.

## Build

`QuickCheck.html` is generated; edit `src/` and rebuild:

```
npm install
npm run build
```

`build.mjs` inlines `pdf-lib` (writes the PDF), `pdfjs-dist` (draws the preview), `src/bleed.js` (the bleed
engine) and `src/preflight.js` (the sales preflight checks) into `src/index.html` to produce the one-file `QuickCheck.html`. `index.html` just redirects to it.

`npm test` runs the engine's and the service's unit tests. `npm run check-samples` renders the PDFs in `test/samples/` (not in git)
before and after with Ghostscript and reports any pixel differences inside the trim; it prints install instructions
if Ghostscript is missing.

## Bleed engine

`src/bleed.js` comes from Bleedline. The `upstream` remote points there (fetch only), so engine fixes can be
merged in with `git fetch upstream` and `git merge upstream/main`.
