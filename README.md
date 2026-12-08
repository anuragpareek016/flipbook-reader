# FlipBook Reader

**OpenFrontier Labs · Developed by Anurag Pareek**

A native macOS PDF flipbook reader combining realistic corner-curl physics, continuous scroll, tactile annotations, focus tools, and durable atomic persistence.

## Highlights

- **Spring-Damped Page Curl & Continuous Scroll (`public/flip-engine.js`, `public/app.js`)**:
  - Dual-mask page curl with dynamic edge grab (`0%–100%` height), hover corner cue, and hard-cover 3D turns
  - Continuous Scroll and Single / Double Page Flip views (`⌘1` / `⌘2` / `⌘3`, `V`, `⇧V`)
  - Per-page proportional aspect fitting for mixed portrait, landscape, and square PDFs
- **Core PDF Capabilities (via Mozilla PDF.js)**:
  - Interactive internal/external PDF Link annotations (`⌥←` Jump Back history + sanitized external links)
  - Logical printed `/PageLabels` (Roman numerals, front-matter prefixes, cover labels) across navigation, search, thumbnails, outline, and saves
  - Password prompt (`#passwordModal`) for encrypted PDFs
  - Batched multi-page full-text search with page highlights, canvas memory cleanup, and bounded caches
  - 3× HD Snip capture (`S`), Highlights, Margin Sticky Notes (`⌥+Click`), Sticky Page Tabs (`⇧B`), Reference Pin cards (`P`), Magnifier Lens (`M`), Focus Line Curtain (`R`), and Paper Fiber Grain stock (`G`)
- **Durable State & Security (`server.mjs`)**:
  - Per-book atomic JSON files (`$DEVELOPER_ROOT/data/flipbook-reader/books/<id>.json`), cross-process locking (`library.lock`), stale-write rejection, Undo stack, and content-hash auto-relink when PDFs move
  - Byte-range PDF streaming, localhost origin/CSRF validation, and security headers (`X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Content-Security-Policy`)
- **Native macOS Shell & CLI (`macos/`, `bin/flipbook`)**:
  - Multi-window `AppKit` + `WKWebView` app (`⌘N`, `⇧⌘O`), Finder Open With & drag-and-drop, automatic backend/renderer crash recovery, quit-time state flush, native Lookup & Translation, and offline Web Audio / ComfortSounds engines

## Project Structure

- `server.mjs` — Localhost HTTP/range-streaming server and atomic library/annotation storage
- `public/flip-engine.js` — Standalone page-curl geometry, spring physics, and fold shadow engine
- `public/app.js` — PDF.js pipeline, annotations, search, magnifier, curtain, zoom/pan, and UI controller
- `public/sound.js` — Offline Web Audio paper-turn sound synthesizer
- `public/styles.css` & `public/index.html` — Borderless dark neumorphic UI and accessible focus styles
- `macos/` — Swift `WKWebView` host (`FlipBookReader.swift`), icon generator (`make_icon.swift`), `Info.plist`, and `build.sh`
- `bin/flipbook` — macOS CLI launcher (`flipbook book.pdf#p=50`, `--web`)
- `test/` — Automated Node test suites (`npm run check`, `npm test`)

## Build & Verify (macOS)

```bash
npm install
npm run check
npm test
./macos/build.sh
```

Or launch directly from the terminal:

```bash
flipbook /path/to/book.pdf --page 1
```
